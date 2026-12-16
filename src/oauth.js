import { createSafeFetch } from "@atproto-labs/fetch-node";
import { IdResolver } from "@atproto/identity";
import { NodeOAuthClient } from "@atproto/oauth-client-node";
import { isValidDid, isValidHandle } from "@atproto/syntax";
import { createIdentity } from "./identity.js";
import { CLIENT_SCOPE, missingScopes } from "./scopes.js";

// A failed OAuth return. `detail` is safe to log: OAuth error codes and scope
// strings only, never codes, tokens or state.
function authError(reason, message, detail = {}) {
  return Object.assign(new Error(message), { reason, detail });
}
import { expiringStore } from "./store.js";

const oauthFetch = createSafeFetch({
  allowImplicitRedirect: true,
  timeout: 12000,
  responseMaxSize: 64 * 1024,
});

export function clientMetadata(origin, { confidential }) {
  const callback = origin + "/oauth/callback";
  const local = origin.startsWith("http:");
  return {
    client_id: local
      ? "http://localhost?" +
        new URLSearchParams({ redirect_uri: callback, scope: CLIENT_SCOPE })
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
    scope: CLIENT_SCOPE,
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

export function createAtproto(
  origin,
  { key, store = (_name, ttl) => expiringStore(ttl), localPds } = {},
) {
  const local = localPds && localIdentity(localPds);
  const state = store("pds-state", 10 * 60_000);
  const sessions = store("pds-sessions", 100 * 86400_000);
  const locks = new Map();
  const metadata = clientMetadata(origin, { confidential: Boolean(key) });
  const clients = new Map();

  // The OAuth client keys sessions by DID, so each purpose (sign-in, owner
  // setup, one room) gets its own client over a prefixed session store. A
  // room grant can then never replace another room's or the owner's grant.
  function client(purpose) {
    if (!clients.has(purpose)) {
      const prefix = purpose + "|";
      clients.set(
        purpose,
        new NodeOAuthClient({
          clientMetadata: metadata,
          ...(key && { keyset: [key] }),
          fetch: local ? fetch : oauthFetch,
          ...(local && { allowHttp: true, identityResolver: local }),
          stateStore: state,
          sessionStore: {
            get: (did) => sessions.get(prefix + did),
            set: (did, value) => sessions.set(prefix + did, value),
            del: (did) => sessions.del(prefix + did),
          },
          async requestLock(name, fn) {
            const lock = prefix + name;
            const next = (locks.get(lock) ?? Promise.resolve())
              .catch(() => {})
              .then(fn);
            locks.set(lock, next);
            try {
              return await next;
            } finally {
              if (locks.get(lock) === next) locks.delete(lock);
            }
          },
        }),
      );
    }
    return clients.get(purpose);
  }
  const base = client("signin");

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
        state: JSON.stringify({ appState, purpose, scope }),
        signal: AbortSignal.timeout(15000),
      });
    },
    async callback(params, acceptsState) {
      // Check the browser binding before exchanging the upstream code.
      const saved = await state.get(params.get("state"));
      const requested = saved && JSON.parse(saved.appState);
      if (!requested || !(await acceptsState(requested.appState)))
        throw authError("expired", "Sign-in expired. Start again.");
      if (params.get("error"))
        throw authError(
          "issuer",
          "Your account's server declined the request.",
          {
            issuerError: params.get("error"),
          },
        );
      let session;
      try {
        ({ session } = await client(requested.purpose).callback(params));
      } catch (error) {
        throw authError("exchange", "Couldn't finish signing in. Try again.", {
          cause: error?.name ?? "Error",
        });
      }
      const { scope } = await session.getTokenInfo();
      const missing = missingScopes(scope, requested.scope, session.did);
      if (missing.length)
        throw authError("scope", "Approve the requested access.", {
          missing,
          granted: String(scope ?? "")
            .split(/\s+/)
            .filter(Boolean),
        });
      return { did: session.did, purpose: requested.purpose, scope };
    },
    restore: (purpose, did) => client(purpose).restore(did),
  };
}
