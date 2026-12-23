import { P256Keypair } from "@atproto/crypto";
import {
  COMMIT_MAC_PROFILE,
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  RECORD_MAC_PROFILE,
  verifyCommitMac,
  verifyRecordMac,
} from "@atproto/space";
import { SPACE_TYPE } from "./scopes.js";

export class SpaceError extends Error {
  constructor(status, body) {
    super(
      body?.message ?? body?.error ?? "Spaces request failed (" + status + ")",
    );
    this.status = status;
    this.error = body?.error;
  }
}

// Retry-After from an untrusted server: whole seconds (an HTTP date or junk
// gives undefined, and callers use their fallback).
export function retryAfterSeconds(response) {
  const value = response.headers?.get?.("retry-after");
  return value && /^\d{1,10}$/.test(value.trim()) ? Number(value) : undefined;
}

// Bounds on what an untrusted PDS can make one request read.
export const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_PAGES = 50;
export const MAX_ITEMS = 5000;
export const MAX_WRITERS = 200;

const tooLarge = () => new SpaceError(502, { error: "ResponseTooLarge" });

async function readText(response, max = RESPONSE_MAX_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (declared > max) {
    await response.body?.cancel?.().catch(() => {});
    throw tooLarge();
  }
  if (!response.body?.getReader) return (await response.text?.()) ?? "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Follows a remote cursor with a page and item budget, and stops if the
// cursor doesn't advance. `next(cursor)` returns { items, cursor }.
export async function paginate(
  next,
  { maxPages = MAX_PAGES, maxItems = MAX_ITEMS } = {},
) {
  const out = [];
  const seen = new Set();
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const { items, cursor: after } = await next(cursor);
    if (!Array.isArray(items)) throw new SpaceError(502, { error: "BadPage" });
    out.push(...items);
    if (out.length > maxItems)
      throw new SpaceError(502, { error: "TooManyItems" });
    if (!items.length || !after || typeof after !== "string") return out;
    if (seen.has(after)) return out;
    seen.add(after);
    cursor = after;
  }
  throw new SpaceError(502, { error: "TooManyPages" });
}

// A repo host must not point at this deployment's private network names.
export function checkPds(pds, { allowHttp = false } = {}) {
  let url;
  try {
    url = new URL(pds);
  } catch {
    throw new SpaceError(502, { error: "UnknownRepo" });
  }
  if (
    !(url.protocol === "https:" || (allowHttp && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    /(^|\.)internal\.?$/i.test(url.hostname)
  )
    throw new SpaceError(502, { error: "ForbiddenHost" });
  return url;
}

async function parse(response) {
  const text = await readText(response);
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok)
    throw Object.assign(new SpaceError(response.status, body), {
      retryAfter: retryAfterSeconds(response),
    });
  return body;
}

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value != null) search.set(key, value);
  const text = search.toString();
  return text ? "?" + text : "";
}

const bytes = (value) => Uint8Array.from(Buffer.from(value.$bytes, "base64"));

// The Spaces protocol (com.atproto.space.*, memberspace policy) as this app
// uses it. Calls an account makes go through its OAuth session; reads of a
// room's data use a Space credential the room's authority issues, signed
// with a fresh P-256 key, against the PDS that hosts each repo.
// `allowHttp` is for a local development PDS only.
export function createSpaces({
  resolve,
  fetch: fetchImpl = fetch,
  allowHttp = false,
}) {
  const hosts = new Map();
  async function host(did) {
    if (!hosts.has(did))
      hosts.set(
        did,
        resolve(did).then(
          (identity) => {
            if (!identity?.pds)
              throw new SpaceError(502, { error: "UnknownRepo" });
            checkPds(identity.pds, { allowHttp });
            return identity;
          },
          (error) => {
            hosts.delete(did);
            throw error;
          },
        ),
      );
    return hosts.get(did);
  }

  const call = async (session, method, nsid, params, body) =>
    parse(
      await session.fetchHandler(
        "/xrpc/" + nsid + query(params ?? {}),
        body === undefined
          ? { method, redirect: "error" }
          : {
              method,
              redirect: "error",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      ),
    );

  async function signed(credential, repo, nsid, params, extra = {}) {
    const { pds } = await host(repo);
    const { headers } = await createSpaceSigHeaders({
      authorization: "Atproto-Space-Credential " + credential.token,
      audience: repo,
      keypair: credential.keypair,
    });
    return fetchImpl(new URL("/xrpc/" + nsid + query(params), pds), {
      headers: { ...headers, ...extra },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  }

  // A read whose answer carries a MAC, which the repo's host computes for us
  // with the author's KEM key. The caller checks it against `mac`.
  async function withMac(profile, credential, repo, nsid, params) {
    const { didDoc } = await host(repo);
    const kem = didDoc?.verificationMethod?.find((method) =>
      method.id.endsWith("#atproto_kem"),
    );
    if (!kem) throw new SpaceError(502, { error: "NoKemKey" });
    const encapsulation = await encapsulate(
      "did:key:" + kem.publicKeyMultibase,
    );
    const response = await signed(credential, repo, nsid, params, {
      "accept-signature": formatMacRequest(profile, encapsulation.keyShare),
    });
    const body = await parse(response);
    return { body, mac: { ...encapsulation, headers: response.headers } };
  }

  return {
    async createSpace(session, skey) {
      const { space } = await call(
        session,
        "POST",
        "com.atproto.space.createSpace",
        null,
        {
          spaceType: SPACE_TYPE,
          skey,
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      );
      return space;
    },
    putMembers: (session, space, members) =>
      call(session, "POST", "com.atproto.memberspace.putMembers", null, {
        space,
        members,
      }),
    removeMembers: (session, space, dids) =>
      call(session, "POST", "com.atproto.memberspace.removeMembers", null, {
        space,
        dids,
      }),
    listMembers: (session, space, cursor) =>
      call(session, "GET", "com.atproto.memberspace.listMembers", {
        space,
        cursor,
      }),
    putRecord: (session, space, collection, rkey, record) =>
      call(session, "POST", "com.atproto.space.putRecord", null, {
        space,
        repo: session.did,
        collection,
        rkey,
        record,
      }),
    createRecord: (session, space, collection, rkey, record) =>
      call(session, "POST", "com.atproto.space.createRecord", null, {
        space,
        repo: session.did,
        collection,
        rkey,
        record,
      }),
    // Succeeds when the record is already gone.
    deleteRecord: (session, space, collection, rkey) =>
      call(session, "POST", "com.atproto.space.deleteRecord", null, {
        space,
        repo: session.did,
        collection,
        rkey,
      }),
    getOwnRecord: (session, space, collection, rkey) =>
      call(session, "GET", "com.atproto.space.getRecord", {
        space,
        repo: session.did,
        collection,
        rkey,
      }),
    listSpaces: (session, cursor) =>
      call(session, "GET", "com.atproto.space.listSpaces", {
        spaceType: SPACE_TYPE,
        cursor,
      }),

    // A credential for one Space, issued by its authority to this account.
    // The authority refuses anyone who isn't currently a member.
    // `notify` ({endpoint, token}) registers or renews push for this Space
    // until the credential expires (com.atproto.space.notifySpaceUpdate).
    async authorize(session, space, authority, notify) {
      // Tag which step failed so admission failures can be diagnosed.
      const step = (name) => (error) => {
        throw Object.assign(error ?? new Error(name), { step: name });
      };
      const { token: delegationToken } = await call(
        session,
        "GET",
        "com.atproto.space.getDelegationToken",
        { space },
      ).catch(step("getDelegationToken"));
      const keypair = await P256Keypair.create();
      const { pds } = await host(authority).catch(step("resolveAuthority"));
      const { credential } = await fetchImpl(
        new URL("/xrpc/com.atproto.space.authorizeSpaceSync", pds),
        {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            space,
            credentialKey: keypair.did(),
            delegationToken,
            ...(notify && { notify }),
          }),
          signal: AbortSignal.timeout(15000),
        },
      )
        .then(parse)
        .catch(step("authorizeSpaceSync"));
      return { token: credential, keypair, space, authority };
    },

    async listWriters(credential) {
      return paginate(
        async (cursor) => {
          const page = await parse(
            await signed(
              credential,
              credential.authority,
              "com.atproto.space.listWriters",
              { space: credential.space, cursor },
            ),
          );
          return { items: page.repos, cursor: page.cursor };
        },
        { maxPages: 10, maxItems: MAX_WRITERS },
      );
    },

    // One record, checked like the operations below. A host refuses to read
    // one for a Space credential that doesn't ask for its MAC.
    async getRecord(credential, repo, collection, rkey) {
      const { space } = credential;
      const { body, mac } = await withMac(
        RECORD_MAC_PROFILE,
        credential,
        repo,
        "com.atproto.space.getRecord",
        { space, repo, collection, rkey },
      );
      // Our own address, not the one in the answer.
      verifyRecordMac([space, repo, collection, rkey].join("/"), body.cid, mac);
      return body;
    },

    async listRecords(credential, repo, collection, { cursor, limit } = {}) {
      return parse(
        await signed(credential, repo, "com.atproto.space.listRecords", {
          space: credential.space,
          repo,
          collection,
          cursor,
          limit,
        }),
      );
    },

    // Operations after `since`, with the commit they end at.
    async listRepoOps(credential, repo, { since, cursor } = {}) {
      const { body, mac } = await withMac(
        COMMIT_MAC_PROFILE,
        credential,
        repo,
        "com.atproto.space.listRepoOps",
        { space: credential.space, repo, since, cursor, limit: 100 },
      );
      verifyCommitMac({ ...body.commit, data: bytes(body.commit.data) }, mac);
      if (body.commit.repo !== repo || body.commit.space !== credential.space)
        throw new SpaceError(502, { error: "WrongCommit" });
      return body;
    },
  };
}
