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
const { ChatContainer, OAuthState } = await import(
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
