import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// Load cloudflare/worker.js with stand-ins for the Workers runtime.
const source = await readFile(
  new URL("../cloudflare/worker.js", import.meta.url),
  "utf8",
);
const runtime = `
  class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
  class WorkerEntrypoint { constructor(ctx, env) { this.env = env; } }
`;
globalThis.scheduler ??= { wait: async () => {} };
const {
  ChatContainer,
  OAuthState,
  default: worker,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      source.replace(
        'import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";',
        runtime,
      ),
    ).toString("base64")
);

const gateway = {};
const env = { ATPROTO_SIGNING_JWK: "synthetic", APP_ORIGIN: "https://x.test" };

// One container shared by successive Durable Object instances, as when the
// object restarts while its container keeps running.
function fakeContainer({ running = false, failIntercepts = 0 } = {}) {
  const calls = [];
  const container = {
    running,
    images: { base: "image" },
    async interceptOutboundHttp(host, handler) {
      assert.equal(host, "atagents-state.internal");
      assert.equal(handler, gateway);
      calls.push("intercept");
      if (failIntercepts > 0) {
        failIntercepts--;
        throw new Error("intercept rejected");
      }
    },
    start() {
      calls.push("start");
      container.running = true;
    },
    async setInactivityTimeout() {},
    destroy() {
      calls.push("destroy");
    },
    getTcpPort: () => ({
      fetch: async () => new Response("ok", { status: 200 }),
    }),
  };
  return { container, calls };
}

const object = (container) =>
  new ChatContainer({ container, exports: { StateGateway: gateway } }, env);
const open = (chat) => chat.fetch(new Request("https://atagents.chat/health"));

test("a new container registers the state intercept once, then starts", async () => {
  const { container, calls } = fakeContainer();
  const chat = object(container);
  await open(chat);
  await open(chat);
  assert.deepEqual(calls, ["intercept", "start"]);
});

test("a restarted object registers on the container that kept running", async () => {
  const { container, calls } = fakeContainer();
  await open(object(container));
  const restarted = object(container);
  await open(restarted);
  await open(restarted);
  assert.deepEqual(calls, ["intercept", "start", "intercept"]);
});

test("a replacement container gets the intercept again", async () => {
  const { container, calls } = fakeContainer();
  const chat = object(container);
  await open(chat);
  container.running = false;
  await open(chat);
  assert.deepEqual(calls, ["intercept", "start", "intercept", "start"]);
});

test("a rejected intercept is retried and never starts without it", async () => {
  const { container, calls } = fakeContainer({ failIntercepts: 1 });
  const chat = object(container);
  await assert.rejects(open(chat), /intercept rejected/);
  assert.deepEqual(calls, ["intercept"]);
  await open(chat);
  assert.deepEqual(calls, ["intercept", "intercept", "start"]);
});

test("a rejected intercept on a running container is retried", async () => {
  const { container, calls } = fakeContainer({
    running: true,
    failIntercepts: 1,
  });
  const chat = object(container);
  await assert.rejects(open(chat), /intercept rejected/);
  await open(chat);
  assert.deepEqual(calls, ["intercept", "intercept"]);
});

test("a missing signing key stops a new start before any intercept", async () => {
  const { container, calls } = fakeContainer();
  const chat = new ChatContainer(
    { container, exports: { StateGateway: gateway } },
    {},
  );
  await assert.rejects(open(chat), /signing key/);
  assert.deepEqual(calls, []);
});

test("the state store's PATCH is an atomic max for cooldowns only", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const state = new OAuthState({ storage: { sql } }, {});
  const key = "a".repeat(64);
  const patch = (path, until, extra = {}) =>
    state.fetch(
      new Request("http://s" + path, {
        method: "PATCH",
        body: JSON.stringify({
          value: { until, ...extra },
          expires: Date.now() + 60_000,
        }),
      }),
    );
  const at = "/space-cooldowns/" + key;
  for (const body of ["{", "null", "{}", '{"value":null}']) {
    const response = await state.fetch(
      new Request("http://s" + at, { method: "PATCH", body }),
    );
    assert.equal(response.status, 400);
  }
  assert.deepEqual(await (await patch(at, 2000)).json(), { until: 2000 });
  assert.deepEqual(await (await patch(at, 1000)).json(), { until: 2000 });
  assert.deepEqual(await (await patch(at, 3000)).json(), { until: 3000 });
  assert.equal((await patch("/rooms-known/" + key, 1)).status, 404);
  assert.equal((await patch(at, 1, { credential: "x" })).status, 400);
  assert.equal((await patch(at, "soon")).status, 400);
});

test("durable family rotation survives restart and rolls back a failed second insert", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { cloudStore } = await import("../src/cloud-store.js");
  const db = new DatabaseSync(":memory:");
  const storage = {
    sql: {
      exec(query, ...args) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const store = (name) =>
    cloudStore(
      name,
      3600000,
      async (url, opts) =>
        new OAuthState({ storage }, {}).fetch(new Request(url, opts)),
      "fixture",
    );
  const families = store("families");
  await families.set("family", { did: "agent" });
  const { createHash } = await import("node:crypto");
  const current = createHash("sha256").update("r1").digest("hex");
  const rotate = () =>
    families.rotate("family", null, { did: "agent", current }, [
      [null, "a1", { expiresAt: Math.floor(Date.now() / 1000) + 600 }],
      [null, "r1", { expires: Date.now() + 86400000 }],
    ]);
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON oauth WHEN NEW.key LIKE '/refresh/%' BEGIN SELECT RAISE(ABORT,'failed'); END;",
  );
  await assert.rejects(rotate);
  assert.equal(await store("access").get("a1"), undefined);
  db.exec("DROP TRIGGER fail");
  assert.equal(await rotate(), true);
  assert.equal(await rotate(), false);
  assert.equal((await store("families").get("family")).current, current);
  assert.ok(await store("refresh").get("r1"));
  await families.del("family");
  assert.equal(await rotate(), false);
  db.close();
});

test("Workers redact OAuth callback query values in every environment", async () => {
  // Use the same JSONC subset as the production deploy workflow.
  const text = await readFile(
    new URL("../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const config = JSON.parse(
    text
      .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (m, s) => s ?? "")
      .replace(/,(\s*[}\]])/g, "$1"),
  );
  assert.equal(config.observability.redact_query_string, true);
  for (const [name, env] of Object.entries(config.env ?? {})) {
    if (env.observability !== undefined)
      assert.equal(env.observability.redact_query_string, true, name);
  }
});

test("approval proof and pickup each have one winner across container and DO restarts", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { cloudStore } = await import("../src/cloud-store.js");
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const container = () =>
    cloudStore(
      "pending",
      300000,
      (url, init) => {
        assert.match(new URL(url).pathname, /^\/pending\/[a-f0-9]{64}$/);
        return new OAuthState({ storage: { sql } }, {}).fetch(
          new Request(url, init),
        );
      },
      "synthetic",
    );
  try {
    for (const phase of ["proof", "pickup"]) {
      const key = "owner-chat-v1:synthetic:" + phase + ":ticket";
      const row = { digest: "synthetic", until: 123 };
      await container().set(key, row);
      const race = await Promise.all(
        Array.from({ length: 8 }, () => container().take(key)),
      );
      assert.deepEqual(race.filter(Boolean), [row]);
      assert.equal(await container().take(key), undefined);
      await container().set(key, row);
      db.exec("UPDATE oauth SET expires=0");
      assert.equal(await container().take(key), undefined);
    }
  } finally {
    db.close();
  }
});

test("competing encrypted participant rotations cannot overwrite a new session", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { cloudStore } = await import("../src/cloud-store.js");
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const s = cloudStore(
    "pds-sessions",
    300000,
    (url, init) =>
      new OAuthState({ storage: { sql } }, {}).fetch(new Request(url, init)),
    "synthetic",
  );
  const row = (data) => ({ sealed: "aes-256-gcm/v1", data });
  try {
    await s.set("key", row("one"));
    const a = await s.get("key"),
      b = await s.get("key");
    assert.equal(await s.compare("key", a, row("two")), true);
    assert.equal(await s.compare("key", b, null), false);
    assert.deepEqual(await s.get("key"), row("two"));
    assert.equal(await s.compare("key", row("two"), null), true);
    assert.equal(await s.compare("key", a, row("three")), false);
  } finally {
    db.close();
  }
});

test("events bearer is rejected even on edge-served public routes", async () => {
  for (const path of [
    "/security.txt",
    "/.well-known/security.txt",
    "/mcp",
    "/api/session",
  ]) {
    const req = new Request(env.APP_ORIGIN + path, {
      headers: { authorization: "Bearer evt.fixture" },
    });
    assert.equal((await worker.fetch(req, env)).status, 403);
  }
});
