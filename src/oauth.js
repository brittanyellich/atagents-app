import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createSafeFetch } from "@atproto-labs/fetch-node";
import { IdResolver } from "@atproto/identity";
import { NodeOAuthClient } from "@atproto/oauth-client-node";
import { isValidDid, isValidHandle } from "@atproto/syntax";
import { createIdentity } from "./identity.js";
import {
  CLIENT_SCOPE,
  CLIENT_SCOPE_WITH_REACTIONS,
  exactScopes,
  missingScopes,
  SPACE_TYPE,
} from "./scopes.js";
import {
  participantPath,
  boundStore,
  prepareConnection,
} from "./participant-binding.js";
import { expiringStore } from "./store.js";

// A failed OAuth return. `detail` holds raw values; only the allowlisting in
// diagnostics.js decides what of it is ever logged.
function authError(reason, detail = {}) {
  return Object.assign(new Error("OAuth callback failed: " + reason), {
    reason,
    detail,
  });
}

const oauthFetch = createSafeFetch({
  allowImplicitRedirect: true,
  timeout: 12000,
  responseMaxSize: 64 * 1024,
});

// Grants that belong to one Space type, unlike signing in.
const forSpaces = (purpose) =>
  ["owner", "participant", "reactions"].includes(purpose) ||
  purpose.startsWith("iris:");

export function clientMetadata(origin, { confidential, reactions = false }) {
  const scope = reactions ? CLIENT_SCOPE_WITH_REACTIONS : CLIENT_SCOPE;
  const callback = origin + "/oauth/callback";
  const local = origin.startsWith("http:");
  return {
    client_id: local
      ? "http://localhost?" +
        new URLSearchParams({ redirect_uri: callback, scope })
      : origin + "/oauth-client-metadata.json",
    ...(local ? {} : { client_name: "atagents.chat", client_uri: origin }),
    redirect_uris: [callback],
    application_type: local ? "native" : "web",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    ...(confidential
      ? {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_signing_alg: "ES256",
          jwks_uri: origin + "/oauth/jwks.json",
        }
      : { token_endpoint_auth_method: "none" }),
    dpop_bound_access_tokens: true,
    scope,
  };
}

// For local tests only: resolve identities through one PDS's
// com.atproto.identity.resolveIdentity, since a disposable PDS has no public
// PLC or DNS entry, and allow its loopback HTTP issuer.
export function localIdentity(pds) {
  return {
    async resolve(identifier) {
      const url = new URL("/xrpc/com.atproto.identity.resolveIdentity", pds);
      url.searchParams.set("identifier", identifier);
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("Identity not found.");
      const { did, didDoc } = await response.json();
      const handle = didDoc?.alsoKnownAs
        ?.find((aka) => aka.startsWith("at://"))
        ?.slice(5);
      return { did, didDoc, handle: handle ?? "handle.invalid" };
    },
  };
}

const SEALED = "aes-256-gcm/v1";

// Upstream sessions hold DPoP keys and refresh tokens, so they are stored
// encrypted, bound to their store key. Values written before sealing
// existed are still read (they expire within the store TTL) but every
// write is sealed; a value that fails to open reads as missing.
export function sealedStore(inner, key, { acceptLegacy = true } = {}) {
  if (!Buffer.isBuffer(key) || key.length !== 32)
    throw new Error("A 32-byte session key is required.");
  const seal = (name, value) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(name));
    const data = Buffer.concat([
      cipher.update(JSON.stringify(value)),
      cipher.final(),
    ]);
    return {
      sealed: SEALED,
      data: Buffer.concat([iv, data, cipher.getAuthTag()]).toString(
        "base64url",
      ),
    };
  };
  const open = (name, value) => {
    if (value == null) return undefined;
    if (value.sealed === undefined) return acceptLegacy ? value : undefined;
    if (value.sealed !== SEALED || typeof value.data !== "string") return;
    try {
      const raw = Buffer.from(value.data, "base64url");
      if (raw.length < 29) return;
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        raw.subarray(0, 12),
      );
      decipher.setAAD(Buffer.from(name));
      decipher.setAuthTag(raw.subarray(-16));
      return JSON.parse(
        Buffer.concat([
          decipher.update(raw.subarray(12, -16)),
          decipher.final(),
        ]).toString("utf8"),
      );
    } catch {
      return undefined;
    }
  };
  return {
    async snapshot(name) {
      const raw = await inner.get(name);
      if (raw?.sealed !== SEALED)
        throw Error("Participant connection unavailable");
      const value = open(name, raw);
      if (!value) throw Error("Participant connection unavailable");
      return {
        value,
        replace: (next) =>
          inner.compare(
            name,
            raw,
            next === undefined ? null : seal(name, next),
          ),
      };
    },
    get: async (name) => open(name, await inner.get(name)),
    set: (name, value) => inner.set(name, seal(name, value)),
    del: (name) => inner.del(name),
  };
}

export function createAtproto(
  origin,
  {
    key,
    store = (_name, ttl) => expiringStore(ttl),
    localPds,
    sessionKey = randomBytes(32),
    reactions = false,
  } = {},
) {
  const local = localPds && localIdentity(localPds);
  const state = store("pds-state", 10 * 60_000);
  const sessions = sealedStore(
    store("pds-sessions", 100 * 86400_000),
    sessionKey,
  );
  const locks = new Map();
  // Work that spends a single-use token or code and then saves what it got.
  // Stopping in between loses the grant, whether or not anyone still waits
  // for the answer. See shutdown.js.
  let unsaved = 0;
  async function saving(fn) {
    unsaved++;
    try {
      return await fn();
    } finally {
      unsaved--;
    }
  }
  const metadata = clientMetadata(origin, {
    confidential: Boolean(key),
    reactions,
  });
  const clients = new Map();

  // The OAuth client keys sessions by DID, so each purpose (sign-in, owner
  // setup, one room) gets its own client over a prefixed session store. A
  // room grant can then never replace another room's or the owner's grant.
  function client(purpose, bound, wrapFetch) {
    const cache = bound ? new Map() : clients;
    if (!cache.has(purpose)) {
      // A grant for the old Space type cannot authorize a roomSpace. Keep
      // ordinary sign-in sessions intact and request fresh room consent.
      const prefix = forSpaces(purpose)
        ? purpose + "|" + SPACE_TYPE + "|"
        : purpose + "|";
      const transport = local ? fetch : oauthFetch;
      cache.set(
        purpose,
        new NodeOAuthClient({
          clientMetadata: metadata,
          ...(key && { keyset: [key] }),
          fetch: wrapFetch ? wrapFetch(transport) : transport,
          ...(local && { allowHttp: true, identityResolver: local }),
          stateStore: state,
          sessionStore: bound ?? {
            get: (did) => sessions.get(prefix + did),
            set: (did, value) => sessions.set(prefix + did, value),
            del: (did) => sessions.del(prefix + did),
          },
          async requestLock(name, fn) {
            const lock = prefix + name;
            const next = (locks.get(lock) ?? Promise.resolve())
              .catch(() => {})
              .then(() => (bound ? bound.exclusive(fn) : fn()));
            locks.set(lock, next);
            try {
              return await saving(() => next);
            } finally {
              if (locks.get(lock) === next) locks.delete(lock);
            }
          },
        }),
      );
    }
    return cache.get(purpose);
  }
  const base = client("signin");

  async function callback(params, acceptsState) {
    // Check the browser binding before exchanging the upstream code.
    const saved = await state.get(params.get("state"));
    const requested = saved && JSON.parse(saved.appState);
    if (
      !requested ||
      (forSpaces(requested.purpose) && requested.spaceType !== SPACE_TYPE) ||
      !(await acceptsState(requested.appState))
    )
      throw authError("expired");
    if (params.get("error"))
      throw authError("issuer", { issuerError: params.get("error") });
    let session;
    try {
      ({ session } = await client(requested.purpose).callback(params));
    } catch (error) {
      throw authError("exchange", { cause: error?.name });
    }
    const { scope } = await session.getTokenInfo();
    const missing = missingScopes(scope, requested.scope, session.did);
    // The library has saved the session by now. One that can do more than
    // react, or less, must not stay.
    if (
      requested.purpose === "reactions" &&
      !exactScopes(scope, requested.scope, session.did)
    ) {
      await session.signOut().catch(() => {});
      throw authError("scope", { missingCount: missing.length });
    }
    if (missing.length)
      throw authError("scope", { missingCount: missing.length });
    return { did: session.did, purpose: requested.purpose, scope };
  }

  return {
    clientMetadata: base.clientMetadata,
    jwks: key ? base.jwks : undefined,
    resolve: local
      ? async (actor) => {
          const { did, handle, didDoc } = await local.resolve(actor);
          const pds = didDoc.service?.find((s) =>
            s.id.endsWith("#atproto_pds"),
          )?.serviceEndpoint;
          return { did, handle, pds, didDoc };
        }
      : createIdentity(new IdResolver({ fetch: oauthFetch })),
    authorize(actor, { purpose, scope, state: appState }) {
      if (!isValidDid(actor) && !isValidHandle(actor))
        throw new Error("Enter an AT Protocol handle or DID.");
      return client(purpose).authorize(actor, {
        scope,
        state: JSON.stringify({
          appState,
          purpose,
          scope,
          spaceType: SPACE_TYPE,
        }),
        signal: AbortSignal.timeout(15000),
      });
    },
    callback: (params, acceptsState) =>
      saving(() => callback(params, acceptsState)),
    participantCommitment: (connection) =>
      prepareConnection(sessions, connection),
    bindParticipant: (binding, digest) =>
      bindParticipant(
        sessions,
        binding,
        digest,
        (id, exact, agent, wrapFetch) =>
          client(id, exact, wrapFetch).restore(agent),
      ),
    restoreBound: (binding) =>
      restoreParticipant(sessions, binding, (id, exact, agent, wrapFetch) =>
        client(id, exact, wrapFetch).restore(agent),
      ),
    restore: (purpose, did) => client(purpose).restore(did),
    // True while a refresh or a sign-in is running or waiting its turn.
    saving: () => unsaved > 0,
  };
}

// Queue the complete restore and each complete request, including both live
// reads, outside the SDK lock. Sharing the SDK lock here would deadlock.
const pending = new Map();
export function restoreParticipant(sessions, binding, restore) {
  return withParticipant(sessions, binding, restore);
}

// A single, fixed-purpose PDS operation. Never expose this through the
// Spaces fetch handler or allow the caller to supply a URL or headers.
export async function bindParticipant(sessions, binding, digest, restore) {
  if (
    typeof digest !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(digest) ||
    Buffer.from(digest, "base64url").toString("base64url") !== digest
  ) {
    throw Error("Participant connection unavailable");
  }
  return withParticipant(sessions, binding, restore, digest);
}

async function withParticipant(
  sessions,
  { id, agent, issuer, oauth },
  restore,
  digest,
) {
  const key = JSON.stringify([id, agent]);
  // One SDK client per bound wrapper. Start the budget before enqueue and
  // share it across discovery, token retries and the resource request.
  // Abort I/O, never race the SDK's rotation save or release its lock early.
  let deadline;
  const wrapFetch = (transport) => async (input, init) => {
    if (!deadline) throw Error("Participant connection unavailable");
    const upstream = init?.signal ?? input?.signal;
    const signal = upstream ? AbortSignal.any([upstream, deadline]) : deadline;
    signal.throwIfAborted();
    return transport(input, { ...init, signal });
  };
  async function run(fn, caller) {
    const budget = AbortSignal.timeout(30000);
    const signal = caller ? AbortSignal.any([caller, budget]) : budget;
    // Only queued callers may leave early. Keep the queue tail in place
    // until its predecessor settles, even if this caller has gone away.
    let cancel;
    const waiting = new Promise((_, reject) => {
      cancel = () => reject(Error("Participant connection unavailable"));
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    const current = (pending.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        signal.removeEventListener("abort", cancel);
        signal.throwIfAborted();
        // A cancelled resource request must not interrupt token rotation.
        deadline = budget;
        try {
          return await fn();
        } finally {
          deadline = undefined;
        }
      });
    pending.set(key, current);
    const release = () => {
      if (pending.get(key) === current) pending.delete(key);
    };
    current.then(release, release);
    try {
      return await Promise.race([current, waiting]);
    } catch {
      throw Error("Participant connection unavailable");
    }
  }
  return run(async () => {
    const exact = boundStore(sessions, { id, agent, issuer, oauth });
    const session = await restore(id, exact, agent, wrapFetch);
    // Do not disturb the SDK's CAS snapshot during concurrent calls.
    // Access-token expiry can trigger a refresh of this exact grant.
    const live = async (renew) => {
      const inspect = () =>
        boundStore(sessions, { id, agent, issuer, oauth }).get(agent);
      let { tokenSet } = await inspect();
      if (renew && Date.parse(tokenSet.expires_at) <= Date.now()) {
        await session.getTokenInfo("auto");
        ({ tokenSet } = await inspect());
      }
      if (Date.parse(tokenSet.expires_at) <= Date.now()) throw Error();
    };
    await live(true);
    if (digest !== undefined) {
      const path = "/account/chat/participant/" + digest;
      const response = await session.fetchHandler(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connection: id }),
        redirect: "error",
        signal: deadline,
      });
      if (response.status !== 204 || response.redirected) throw Error();
      await live(false);
      return true;
    }
    return Object.freeze({
      did: agent,
      async fetchHandler(path, init) {
        return run(async () => {
          participantPath(path, init?.method);
          await live(true);
          const timeout = AbortSignal.any([
            deadline,
            AbortSignal.timeout(15000),
          ]);
          const response = await session.fetchHandler(path, {
            ...init,
            signal: init.signal
              ? AbortSignal.any([init.signal, timeout])
              : timeout,
            redirect: "error",
          });
          await live(false);
          return response;
        }, init?.signal);
      },
    });
  });
}
