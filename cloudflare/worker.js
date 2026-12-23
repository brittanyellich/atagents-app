import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const PORT = 8080;
const STATE_HOST = "atagents-state.internal";
const DAY = 86400_000;

export class OAuthState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS oauth (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth(expires)");
  }

  async fetch(request) {
    const key = new URL(request.url).pathname;
    if (
      !/^\/(clients|pending|codes|event-codes|access|refresh|pds-state|pds-sessions|browser-sessions|browser-pending|rooms-known|families|invites|invite-inbox|agents-of|connections|space-cooldowns)\/[a-f0-9]{64}$/.test(
        key,
      )
    ) {
      return new Response(null, { status: 404 });
    }
    const now = Date.now();
    switch (request.method) {
      case "PUT": {
        const { value, expires } = await request.json();
        const serialized = JSON.stringify(value);
        if (
          !serialized ||
          serialized.length > 65536 ||
          !Number.isSafeInteger(expires) ||
          expires <= now ||
          expires > now + 101 * DAY
        ) {
          return new Response(null, { status: 400 });
        }
        this.sql.exec("DELETE FROM oauth WHERE expires <= ?", now);
        this.sql.exec(
          "INSERT OR REPLACE INTO oauth VALUES (?, ?, ?)",
          key,
          serialized,
          expires,
        );
        break;
      }
      case "DELETE":
        this.sql.exec("DELETE FROM oauth WHERE key = ?", key);
        break;
      // An atomic max for cooldown deadlines: keeps the later { until }, so
      // concurrent writers can't shorten one. Returns the kept value.
      case "PATCH": {
        if (key.startsWith("/pds-sessions/")) {
          const { expected, next, expires } = await request.json();
          const valid = (v) =>
            typeof v?.sealed === "string" &&
            typeof v?.data === "string" &&
            JSON.stringify(v).length <= 65536;
          const at = Date.now();
          if (
            !valid(expected) ||
            (next !== null && !valid(next)) ||
            !Number.isSafeInteger(expires) ||
            expires <= at ||
            expires > at + 101 * DAY
          )
            return new Response(null, { status: 400 });
          const match = [key, JSON.stringify(expected), at];
          const rows =
            next === null
              ? this.sql.exec(
                  "DELETE FROM oauth WHERE key=? AND value=? AND expires>? RETURNING key",
                  ...match,
                )
              : this.sql.exec(
                  "UPDATE oauth SET value=?, expires=? WHERE key=? AND value=? AND expires>? RETURNING key",
                  JSON.stringify(next),
                  expires,
                  ...match,
                );
          return Response.json({ committed: rows.toArray().length === 1 });
        }
        if (key.startsWith("/families/")) {
          const { expected, next, rows } = await request.json();
          const valid = (id) =>
            typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
          if (
            !Array.isArray(rows) ||
            rows.length !== 2 ||
            !rows.every((row) => Array.isArray(row) && valid(row[0])) ||
            next?.current !== rows[1][0] ||
            (expected !== null && !valid(expected))
          )
            return new Response(null, { status: 400 });
          const [[access, a], [refresh, r]] = rows;
          const deadline = a?.expiresAt * 1000;
          const time = Date.now();
          if (
            !Number.isSafeInteger(deadline) ||
            deadline <= time ||
            deadline > time + 3600000 ||
            !Number.isSafeInteger(r?.expires) ||
            r.expires < deadline ||
            r.expires > time + 90 * DAY ||
            JSON.stringify([next, a, r]).length > 65536
          )
            return new Response(null, { status: 400 });
          const committed = this.ctx.storage.transactionSync(() => {
            const [old] = this.sql
              .exec(
                "SELECT value FROM oauth WHERE key = ? AND expires > ?",
                key,
                time,
              )
              .toArray();
            if (!old) return false;
            const prior = JSON.parse(old.value);
            if ((prior.current ?? null) !== expected || prior.did !== next.did)
              return false;
            this.sql.exec("DELETE FROM oauth WHERE expires <= ?", time);
            this.sql.exec(
              "INSERT INTO oauth VALUES (?, ?, ?)",
              "/access/" + access,
              JSON.stringify(a),
              deadline,
            );
            this.sql.exec(
              "INSERT INTO oauth VALUES (?, ?, ?)",
              "/refresh/" + refresh,
              JSON.stringify(r),
              r.expires,
            );
            this.sql.exec(
              "UPDATE oauth SET value = ?, expires = ? WHERE key = ?",
              JSON.stringify(next),
              Math.min(time + 30 * DAY, r.expires),
              key,
            );
            return true;
          });
          return Response.json({ committed });
        }
        if (!key.startsWith("/space-cooldowns/"))
          return new Response(null, { status: 404 });
        const { value, expires } =
          (await request.json().catch(() => null)) ?? {};
        if (
          !Number.isSafeInteger(value?.until) ||
          Object.keys(value).length !== 1 ||
          !Number.isSafeInteger(expires) ||
          expires <= now ||
          expires > now + DAY
        ) {
          return new Response(null, { status: 400 });
        }
        this.sql.exec("DELETE FROM oauth WHERE expires <= ?", now);
        this.sql.exec(
          `INSERT INTO oauth VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires = excluded.expires
           WHERE json_extract(excluded.value, '$.until') > coalesce(json_extract(oauth.value, '$.until'), 0)`,
          key,
          JSON.stringify({ until: value.until }),
          expires,
        );
        const [row] = this.sql
          .exec("SELECT value FROM oauth WHERE key = ?", key)
          .toArray();
        return new Response(row.value, {
          headers: { "Content-Type": "application/json" },
        });
      }
      case "POST":
      case "GET": {
        // DELETE RETURNING consumes a code or refresh token in one SQLite operation.
        const query =
          request.method === "POST"
            ? "DELETE FROM oauth WHERE key = ? AND expires > ? RETURNING value"
            : "SELECT value FROM oauth WHERE key = ? AND expires > ?";
        const [row] = this.sql.exec(query, key, now).toArray();
        return row
          ? new Response(row.value, {
              headers: { "Content-Type": "application/json" },
            })
          : new Response(null, { status: 404 });
      }
      default:
        return new Response(null, { status: 405 });
    }
    return new Response(null, { status: 204 });
  }
}

// The container proves a state request is its own (not a redirect it was
// tricked into following) with a header derived from the signing key it
// already holds. Must match stateToken() in src/cloud-store.js.
const STATE_HEADER = "x-atagents-state";
// The private scalar of the signing key, or nothing: a missing, empty,
// malformed or public-only key must never yield a predictable token.
// Same rule as signingSecret() in src/cloud-store.js.
function signingSecret(jwk) {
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

// Cached per key, so a changed secret never reuses the old token.
let cached;
async function expectedStateToken(env) {
  const d = signingSecret(env.ATPROTO_SIGNING_JWK);
  if (!d) return;
  if (cached?.d !== d) {
    const token = crypto.subtle
      .digest(
        "SHA-256",
        new TextEncoder().encode("atagents.chat state-gateway v1\n" + d),
      )
      .then((digest) =>
        [...new Uint8Array(digest)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
      );
    cached = { d, token };
    token.catch(() => {
      if (cached?.token === token) cached = undefined;
    });
  }
  return cached.token;
}

function sameToken(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class StateGateway extends WorkerEntrypoint {
  async fetch(request) {
    if (new URL(request.url).hostname !== STATE_HOST)
      return new Response(null, { status: 404 });
    const expected = await expectedStateToken(this.env).catch(() => undefined);
    if (!expected) return new Response(null, { status: 503 });
    if (!sameToken(request.headers.get(STATE_HEADER), expected))
      return new Response(null, { status: 403 });
    const forwarded = new Request(request);
    forwarded.headers.delete(STATE_HEADER);
    return this.env.OAUTH_STATE.getByName("atagents").fetch(forwarded);
  }
}

export class ChatContainer extends DurableObject {
  async fetch(request) {
    this.starting ??= this.ensureReady().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    forwarded.headers.delete("Forwarded");
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) forwarded.headers.set("X-Forwarded-For", ip);
    else forwarded.headers.delete("X-Forwarded-For");
    forwarded.headers.set("X-Forwarded-Proto", "https");
    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  async ensureReady() {
    const container = this.ctx.container;
    if (!container.running && !this.env.ATPROTO_SIGNING_JWK)
      throw new Error("Missing AT Protocol signing key.");
    // Intercepts last until the container stops and can be registered on a
    // running one, so a restarted Durable Object that finds its container still
    // running installs it once per object; a new container needs it again.
    // Without it the container can't reach its state store.
    // https://developers.cloudflare.com/containers/api/durable-object-container/#interceptoutboundhttp
    if (!container.running) this.interceptionReady = undefined;
    this.interceptionReady ??= container
      .interceptOutboundHttp(STATE_HOST, this.ctx.exports.StateGateway)
      .catch((error) => {
        this.interceptionReady = undefined;
        throw error;
      });
    await this.interceptionReady;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "lite",
        enableInternet: true,
        env: {
          ATAGENTS_CLOUDFLARE: "1",
          APP_ORIGIN: this.env.APP_ORIGIN,
          ...(this.env.CHAT_EVENT_GRANTS === "1"
            ? { CHAT_EVENT_GRANTS: "1" }
            : {}),
          ...(this.env.CHAT_REACTIONS
            ? { CHAT_REACTIONS: this.env.CHAT_REACTIONS }
            : {}),
          ...(this.env.IRIS_HOST_KEY && this.env.IRIS_DID
            ? {
                IRIS_HOST_KEY: this.env.IRIS_HOST_KEY,
                IRIS_DID: this.env.IRIS_DID,
              }
            : {}),
          ATPROTO_SIGNING_JWK: this.env.ATPROTO_SIGNING_JWK,
          PORT: String(PORT),
        },
      });
      await container.setInactivityTimeout(120_000);
    }
    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // Wait for the port to open before forwarding a request.
      }
      await scheduler.wait(200);
    }
    throw new Error("atagents.chat did not start.");
  }
}

// A running container may retain its previous environment. Enforce OFF here,
// before forwarding new requests. Revocation by form body must remain usable.
function eventParameters(params) {
  for (const [name, value] of params) {
    if (
      name === "room" ||
      (name === "scope" && value.split(/\s+/).includes("chat:events")) ||
      (name === "code" && value.startsWith("evt."))
    )
      return true;
  }
  return false;
}

async function blockedGrant(request, url) {
  if (eventParameters(url.searchParams)) return true;
  if (request.method !== "POST" || !request.body) return false;
  // The OAuth SDK accepts URL-encoded forms. Never forward an opaque or
  // compressed form that only the downstream body parser could inspect.
  const encoding = request.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") return true;
  const type = request.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return true;
  // Match the SDK's 100 KiB body limit, including chunked transfers. Read
  // only the clone so ordinary PKCE and refresh requests arrive unchanged.
  const reader = request.clone().body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    form = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 100 * 1024) return true;
      form += decoder.decode(value, { stream: true });
    }
    return eventParameters(new URLSearchParams(form + decoder.decode()));
  } finally {
    // Awaiting cancellation of one branch of a tee can wait for the other.
    void reader.cancel().catch(() => {});
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const enabled = env.CHAT_EVENT_GRANTS === "1";
    // Cover edge-served routes as well as the container's bearer guard.
    if (
      /^Bearer\s+evt\./i.test(request.headers.get("authorization") ?? "") &&
      (!enabled || request.method !== "GET" || url.pathname !== "/mcp/events")
    )
      return new Response(null, { status: 403 });
    if (url.origin !== env.APP_ORIGIN) {
      return new Response("Use the canonical atagents.chat URL.", {
        status: 421,
      });
    }
    // Match Express's case-insensitive routes and optional trailing slash.
    if (!enabled && /^\/(authorize|token)\/?$/i.test(url.pathname)) {
      try {
        if (await blockedGrant(request, url))
          return new Response(null, { status: 403 });
      } catch {
        return new Response(null, { status: 403 });
      }
    }
    if (
      url.pathname === "/.well-known/security.txt" ||
      url.pathname === "/security.txt"
    ) {
      if (!["GET", "HEAD"].includes(request.method))
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      const policy = `Contact: https://github.com/brittanyellich/atagents-app/security/advisories/new
Expires: 2027-12-18T00:00:00.000Z
Preferred-Languages: en
Canonical: ${env.APP_ORIGIN}/.well-known/security.txt
`;
      return new Response(request.method === "HEAD" ? null : policy, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Strict-Transport-Security": "max-age=31536000",
        },
      });
    }
    return env.CHAT_CONTAINER.getByName("atagents").fetch(request);
  },
};
