import { getPdsEndpoint, getSigningDidKey } from "@atproto/common-web";
import {
  MST,
  MemoryBlockstore,
  def,
  getAndParseRecord,
  readCarWithRoot,
  verifyProofs,
} from "@atproto/repo";
import { isValidDid } from "@atproto/syntax";

const COLLECTION = "link.ident.endorsement";
const AGENT_OF = "https://ident.link/agent-of/";
const CONFIRMED_TTL = 60 * 60_000;
const NOT_AGENT_TTL = 15 * 60_000;
const FAILED_TTL = 60_000;
const PROFILE_TTL = 15 * 60_000;
const MAX_ENTRIES = 2000;
const AVATAR_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const AVATAR_MAX_BYTES = 1024 * 1024;
// Production's SSRF-safe fetch refuses requests that would follow redirects,
// and a PDS has no reason to redirect these reads.
const PDS_FETCH = () => ({
  redirect: "error",
  signal: AbortSignal.timeout(8000),
});

function boundedCache(now) {
  const entries = new Map();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit || hit.expires <= now()) return (entries.delete(key), undefined);
      return hit;
    },
    set(key, value, ttl) {
      entries.delete(key);
      entries.set(key, { value, expires: now() + ttl });
      while (entries.size > MAX_ENTRIES)
        entries.delete(entries.keys().next().value);
    },
  };
}

// Agent identity per ident.link (agent-app-kit guides/agent-identity.md): an
// account is an agent only when its DID document declares a principal AND
// the principal's repo holds a signed endorsement naming it. Anything less,
// including a network failure, means "not an agent".
export function createAgentIdentity({ resolve, fetch, now = Date.now }) {
  const verdicts = boundedCache(now);
  const profiles = boundedCache(now);

  async function xrpc(pds, method, params, binary) {
    const url = new URL("/xrpc/" + method, pds);
    url.search = new URLSearchParams(params);
    const response = await fetch(url, PDS_FETCH());
    if (!response.ok) {
      const error = new Error(method + " failed (" + response.status + ")");
      error.status = response.status;
      throw error;
    }
    return binary
      ? new Uint8Array(await response.arrayBuffer())
      : response.json();
  }

  async function endorsed(principal, agentDid) {
    const pds = getPdsEndpoint(principal.didDoc);
    const key = getSigningDidKey(principal.didDoc);
    if (!pds || !key) return false;
    const head = await xrpc(pds, "com.atproto.sync.getLatestCommit", {
      did: principal.did,
    });
    const proof = await xrpc(
      pds,
      "com.atproto.sync.getRecord",
      { did: principal.did, collection: COLLECTION, rkey: agentDid },
      true,
    ).catch((error) => {
      if (error.status === 400 || error.status === 404) return undefined;
      throw error;
    });
    if (!proof) return false;
    const { root, blocks } = await readCarWithRoot(proof);
    if (root.toString() !== head.cid) return false;
    const store = new MemoryBlockstore(blocks);
    const commit = await store.readObj(root, def.commit);
    const cid = await MST.load(store, commit.data).get(
      COLLECTION + "/" + agentDid,
    );
    if (!cid) return false;
    const { verified } = await verifyProofs(
      proof,
      [{ collection: COLLECTION, rkey: agentDid, cid }],
      principal.did,
      key,
    );
    if (verified.length !== 1) return false;
    const { record } = await getAndParseRecord(blocks, cid);
    return record?.$type === COLLECTION && record.agent === agentDid;
  }

  async function check(did) {
    const agent = await resolve(did);
    if (!agent || agent.did !== did) return null;
    const declared = new Set(
      (agent.didDoc?.alsoKnownAs ?? [])
        .filter((aka) => typeof aka === "string" && aka.startsWith(AGENT_OF))
        .map((aka) => aka.slice(AGENT_OF.length))
        .filter((principal) => isValidDid(principal) && principal !== did),
    );
    const principals = [];
    let failure;
    for (const principalDid of [...declared].slice(0, 5)) {
      try {
        const principal = await resolve(principalDid);
        if (principal?.did !== principalDid) continue;
        if (await endorsed(principal, did))
          principals.push({ did: principalDid, handle: principal.handle });
      } catch (error) {
        failure ??= error;
      }
    }
    if (principals.length) return { principals };
    // A principal whose PDS couldn't be checked isn't a "no": cache it as a
    // failure (briefly), not as "not an agent".
    if (failure) throw failure;
    return null;
  }

  async function profile(did) {
    const cached = profiles.get(did);
    if (cached) return cached.value;
    let value = null;
    try {
      const account = await resolve(did);
      const { value: record } = await xrpc(
        account.pds,
        "com.atproto.repo.getRecord",
        { repo: did, collection: "app.bsky.actor.profile", rkey: "self" },
      );
      const avatar = record?.avatar;
      const cid = avatar?.ref?.$link ?? avatar?.cid;
      value = {
        pds: account.pds,
        displayName:
          typeof record?.displayName === "string"
            ? record.displayName.slice(0, 64) || undefined
            : undefined,
        avatar:
          typeof cid === "string" &&
          AVATAR_TYPES.has(avatar.mimeType) &&
          !(avatar.size > AVATAR_MAX_BYTES)
            ? cid
            : undefined,
      };
    } catch {}
    profiles.set(did, value, PROFILE_TTL);
    return value;
  }

  return {
    async agentOf(did) {
      const cached = verdicts.get(did);
      if (cached) return cached.value;
      try {
        const value = await check(did);
        verdicts.set(did, value, value ? CONFIRMED_TTL : NOT_AGENT_TTL);
        return value;
      } catch {
        verdicts.set(did, null, FAILED_TTL);
        return null;
      }
    },
    profile,
    // The blob is fetched from the account's own PDS and served same-origin,
    // so the page's CSP can stay img-src 'self'.
    async avatar(did) {
      const found = await profile(did);
      if (!found?.avatar) return;
      const url = new URL("/xrpc/com.atproto.sync.getBlob", found.pds);
      url.search = new URLSearchParams({ did, cid: found.avatar });
      const response = await fetch(url, PDS_FETCH());
      const type = response.headers.get("content-type")?.split(";")[0];
      if (!response.ok || !AVATAR_TYPES.has(type)) return;
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.byteLength > AVATAR_MAX_BYTES) return;
      return { type, body };
    },
  };
}
