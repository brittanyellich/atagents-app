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
const { ChatContainer } = await import(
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
