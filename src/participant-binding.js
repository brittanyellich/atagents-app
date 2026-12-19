import {
  randomUUID,
  createHash,
  createPrivateKey,
  createPublicKey,
} from "node:crypto";
import { PARTICIPANT, SPACE_TYPE } from "./scopes.js";

function requireBinding(ok) {
  if (!ok) throw Error("Participant connection unavailable");
}
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url");

// Only the pilot's unique per-approval namespace. Never a generic DID grant.
export function connectionName(id, agent) {
  requireBinding(
    typeof id === "string" &&
      /^iris:[A-Za-z0-9_-]{43}$/.test(id) &&
      Buffer.from(id.slice(5), "base64url").toString("base64url") ===
        id.slice(5) &&
      typeof agent === "string" &&
      /^did:plc:[a-z2-7]{24}$/.test(agent),
  );
  return id + "|" + SPACE_TYPE + "|" + agent;
}

// RFC 7638 P-256 public components, independent of token rotation.
export function commitment(id, agent, issuer, row) {
  try {
    connectionName(id, agent);
    requireBinding(
      typeof issuer === "string" &&
        issuer.startsWith("https://") &&
        new URL(issuer).origin === issuer,
    );
    const jwk = row.dpopJwk;
    const { crv, kty, x, y } = createPublicKey(
      createPrivateKey({ key: jwk, format: "jwk" }),
    ).export({ format: "jwk" });
    requireBinding(
      crv === "P-256" && kty === "EC" && x === jwk.x && y === jwk.y,
    );
    return hash([
      "chat-participant-connection/v1",
      id,
      agent,
      issuer,
      hash({ crv, kty, x, y }),
    ]);
  } catch {
    requireBinding(false);
  }
}

// Match only explicit Chat participant operations. Reject extra resources,
// extra parameters and duplicate parameters, even when they canonicalize alike.
function scopes(text) {
  requireBinding(typeof text === "string" && text.length < 4096);
  return text
    .split(" ")
    .map((s) => {
      if (s === "atproto") return s;
      const [type, query, ...extra] = s.split("?");
      requireBinding(type === "space:" + SPACE_TYPE && query && !extra.length);
      const entries = [...new URLSearchParams(query)];
      requireBinding(new Set(entries.map(([k]) => k)).size === entries.length);
      return JSON.stringify(
        entries.filter(([k, v]) => k !== "skey" || v !== "*").sort(),
      );
    })
    .sort();
}

export function boundStore(store, { id, agent, issuer, oauth }) {
  const name = connectionName(id, agent);
  const validate = (row) => {
    requireBinding(commitment(id, agent, issuer, row) === oauth);
    const t = row.tokenSet;
    requireBinding(
      t?.sub === agent &&
        t.iss === issuer &&
        [issuer, issuer + "/"].includes(t.aud) &&
        t.token_type === "DPoP" &&
        typeof t.expires_at === "string" &&
        Number.isFinite(Date.parse(t.expires_at)) &&
        JSON.stringify(scopes(t.scope)) === JSON.stringify(scopes(PARTICIPANT)),
    );
    return row;
  };
  let snapshot, held;
  async function available() {
    const current = await store.snapshot(name);
    const { claim, claimedAt } = current.value;
    if (
      typeof claim === "string" &&
      (claimedAt === undefined ||
        (Number.isSafeInteger(claimedAt) && Date.now() - claimedAt > 60000))
    ) {
      // Never restore possibly spent credentials. CAS protects a later login.
      await current.replace(undefined);
      requireBinding(false);
    }
    return current;
  }
  // The SDK locks before reading and through refresh persistence. Claim the
  // encrypted row across isolates too. No timeout takeover: an interrupted
  // rotation may already have spent the old token. Delete stale claims on next use for fresh consent.
  async function exclusive(fn) {
    requireBinding(!held);
    const before = await available();
    let value = validate(before.value);
    const claim = randomUUID();
    requireBinding(await before.replace({ claim, claimedAt: Date.now() }));
    const marker = await store.snapshot(name);
    requireBinding(marker.value.claim === claim);
    held = () => ({
      value,
      replace(next) {
        value = next;
        return true;
      },
    });
    try {
      const result = await fn();
      requireBinding(await marker.replace(value));
      return result;
    } finally {
      snapshot = held = undefined;
    }
  }
  const get = async (did) => {
    requireBinding(did === agent);
    const next = held ? held() : await available();
    const row = validate(next.value);
    snapshot = next;
    return row;
  };
  const replace = async (did, value) => {
    requireBinding(did === agent && snapshot);
    const previous = snapshot;
    snapshot = undefined;
    requireBinding(await previous.replace(value));
  };
  return {
    exclusive,
    get,
    set: (did, row) => replace(did, validate(row)),
    del: (did) => replace(did, undefined),
  };
}

// For the trusted owner setup context only. The host receives the commitment,
// never the connection row, DPoP key, or OAuth tokens.
export async function prepareConnection(store, { id, agent, issuer }) {
  const { value } = await store.snapshot(connectionName(id, agent));
  const oauth = commitment(id, agent, issuer, value);
  await boundStore(store, { id, agent, issuer, oauth }).get(agent);
  return oauth;
}

const allowed = new Map([
  [
    "GET",
    new Set([
      "com.atproto.space.getRecord",
      "com.atproto.space.listSpaces",
      "com.atproto.space.getDelegationToken",
    ]),
  ],
  ["POST", new Set(["com.atproto.space.createRecord"])],
]);
export function participantPath(path, method) {
  requireBinding(typeof path === "string" && !/[#\\\s\x00-\x1f]/.test(path));
  const route = path.split("?", 1)[0];
  requireBinding(
    route.startsWith("/xrpc/") && allowed.get(method)?.has(route.slice(6)),
  );
  return path;
}
