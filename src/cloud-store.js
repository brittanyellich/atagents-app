import { createHash } from "node:crypto";
import { assertTtl } from "./store.js";

// The private scalar of the signing key, or nothing: a missing, empty,
// malformed or public-only key must never yield a predictable token. Same
// rule as signingSecret() in cloudflare/worker.js.
export function signingSecret(jwk) {
  if (typeof jwk !== "string" || !jwk) return;
  let parsed;
  try {
    parsed = JSON.parse(jwk);
  } catch {
    return;
  }
  const d = parsed?.d;
  return typeof d === "string" && /^[A-Za-z0-9_-]{43,}$/.test(d)
    ? d
    : undefined;
}

// The header StateGateway (cloudflare/worker.js) requires, derived from the
// signing key both sides already hold.
export function stateToken(jwk = process.env.ATPROTO_SIGNING_JWK) {
  const d = signingSecret(jwk);
  if (!d) return;
  return createHash("sha256")
    .update("atagents.chat state-gateway v1\n" + d)
    .digest("hex");
}

// Durable state through the Worker's OAuthState Durable Object.
export function cloudStore(namespace, ttl, fetcher = fetch, token) {
  assertTtl(ttl);
  async function request(method, key, body) {
    if (typeof key !== "string") return;
    const hash = createHash("sha256").update(key).digest("hex");
    const unavailable = () => new Error("Session storage unavailable.");
    // Read the key on every request rather than caching a token.
    const header = token ?? stateToken();
    if (!header) throw unavailable();
    const response = await fetcher(
      "http://atagents-state.internal/" + namespace + "/" + hash,
      {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: {
          "x-atagents-state": header,
          ...(body && { "Content-Type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      },
    ).catch(() => {
      throw unavailable();
    });
    // A write counts only once the gateway says it stored it (204).
    if (method === "PUT") {
      if (response.status !== 204) throw unavailable();
      return;
    }
    // Deleting something already gone is fine; reads of a missing key are
    // undefined.
    if (response.status === 404 || response.status === 204) return;
    if (!response.ok) throw unavailable();
    return response.json();
  }
  return {
    get: (key) => request("GET", key),
    set: (key, value) =>
      request("PUT", key, { value, expires: Date.now() + ttl }),
    del: (key) => request("DELETE", key),
    raise: (key, value) =>
      request("PATCH", key, { value, expires: Date.now() + ttl }),
    async compare(key, expected, next) {
      const result = await request("PATCH", key, {
        expected,
        next,
        expires: Date.now() + ttl,
      });
      return result?.committed === true;
    },
    async rotate(key, expected, next, rows) {
      const result = await request("PATCH", key, {
        expected,
        next,
        rows: rows.map(([, id, value]) => [
          createHash("sha256").update(id).digest("hex"),
          value,
        ]),
      });
      return result?.committed === true;
    },
    take: (key) => request("POST", key),
  };
}
