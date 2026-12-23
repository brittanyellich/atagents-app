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
function fakeContainer({
  running = false,
  failIntercepts = 0,
  info = { image: "image", labels: { version: "v1" } },
} = {}) {
  const calls = [];
  let exited = Promise.withResolvers();
  const container = {
    running,
    info: running ? info : null,
    images: { base: "image" },
    healthy: true,
    onSignal: () => container.exit(),
    exit(error) {
      container.running = false;
      container.info = null;
      error ? exited.reject(error) : exited.resolve();
    },
    async interceptOutboundHttp(host, handler) {
      assert.equal(host, "atagents-state.internal");
      assert.equal(handler, gateway);
      calls.push("intercept");
      if (failIntercepts > 0) {
        failIntercepts--;
        throw new Error("intercept rejected");
      }
    },
    async inspect() {
      calls.push("inspect");
      return container.info;
    },
    monitor: () => exited.promise,
    signal(number) {
      calls.push("signal " + number);
      container.onSignal();
    },
    start(options) {
      assert.equal(container.running, false, "never two at once");
      calls.push("start");
      container.started = options;
      container.running = true;
      container.info = { image: options.image, labels: options.labels ?? {} };
      exited = Promise.withResolvers();
    },
    async setInactivityTimeout() {
      calls.push("timeout");
    },
    async destroy() {
      calls.push("destroy");
      container.exit();
    },
    getTcpPort: () => ({
      fetch: async () =>
        new Response("ok", { status: container.healthy ? 200 : 500 }),
    }),
  };
  return { container, calls };
}

const object = (container, version = "v1", extra = {}) =>
  new ChatContainer(
    { container, exports: { StateGateway: gateway } },
    { ...env, CF_VERSION_METADATA: { id: version }, ...extra },
  );
const open = (chat) => chat.fetch(new Request("https://atagents.chat/health"));
const REPLACED = ["intercept", "start", "timeout"];

test("a new container registers the state intercept once, then starts", async () => {
  const { container, calls } = fakeContainer();
  const chat = object(container);
  await open(chat);
  await open(chat);
  assert.deepEqual(calls, ["intercept", "start", "timeout"]);
});

test("a restarted object registers on the container that kept running", async () => {
  const { container, calls } = fakeContainer();
  await open(object(container));
  const restarted = object(container);
  await open(restarted);
  await open(restarted);
  assert.deepEqual(calls, [
    ...["intercept", "start", "timeout"],
    ...["intercept", "inspect", "timeout"],
  ]);
});

test("a replacement container gets the intercept again", async () => {
  const { container, calls } = fakeContainer();
  const chat = object(container);
  await open(chat);
  container.exit();
  await open(chat);
  assert.deepEqual(calls, [...REPLACED, ...REPLACED]);
});

test("a rejected intercept is retried and never starts without it", async () => {
  const { container, calls } = fakeContainer({ failIntercepts: 1 });
  const chat = object(container);
  await assert.rejects(open(chat), /intercept rejected/);
  assert.deepEqual(calls, ["intercept"]);
  await open(chat);
  assert.deepEqual(calls, ["intercept", ...REPLACED]);
});

test("a rejected intercept on a running container is retried", async () => {
  const { container, calls } = fakeContainer({
    running: true,
    failIntercepts: 1,
  });
  const chat = object(container);
  await assert.rejects(open(chat), /intercept rejected/);
  await open(chat);
  assert.deepEqual(calls, ["intercept", "intercept", "inspect", "timeout"]);
});

test("without a signing key nothing starts, and a running one is stopped", async () => {
  for (const running of [false, true]) {
    const { container, calls } = fakeContainer({ running });
    const chat = object(container, "v1", { ATPROTO_SIGNING_JWK: undefined });
    const response = await open(chat);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "10");
    assert.equal(container.running, false);
    assert.deepEqual(calls, running ? ["intercept", "signal 15"] : []);
  }
});

test("a new version drains the old container, then starts its own", async () => {
  const { container, calls } = fakeContainer({ running: true });
  const chat = object(container, "v2");
  const responses = await Promise.all([open(chat), open(chat), open(chat)]);
  assert.deepEqual(
    responses.map(({ status }) => status),
    [200, 200, 200],
  );
  // The old one can reach the state store before it is told to stop.
  const expected = ["intercept", "inspect", "signal 15", ...REPLACED];
  assert.deepEqual(calls, expected);
  await open(chat);
  assert.deepEqual(calls, expected, "checked once");
  assert.deepEqual(container.started.labels, { version: "v2" });
  assert.equal(container.started.env.CHAT_VERSION, "v2");
  assert.doesNotMatch(JSON.stringify(container.started.labels), /synthetic/);
});

test("a container from before labels is replaced", async () => {
  const info = { image: "image", labels: {} };
  const { container, calls } = fakeContainer({ running: true, info });
  await open(object(container));
  assert.ok(calls.includes("signal 15"));
  assert.deepEqual(container.info.labels, { version: "v1" });
});

test("a container that is still starting is looked at again, not replaced", async () => {
  const info = { image: "", labels: {} };
  const { container, calls } = fakeContainer({ running: true, info });
  const inspect = container.inspect;
  container.inspect = async () => {
    const seen = await inspect();
    container.info = { image: "image", labels: { version: "v1" } };
    return seen;
  };
  await open(object(container));
  assert.deepEqual(calls, ["intercept", "inspect", "inspect", "timeout"]);
});

test("a container that stops while being looked at is simply started", async () => {
  const { container, calls } = fakeContainer({ running: true });
  container.inspect = async () => {
    container.exit();
    return null;
  };
  assert.equal((await open(object(container, "v2"))).status, 200);
  assert.deepEqual(calls, ["intercept", ...REPLACED]);
});

test("if it can't tell, it keeps serving and looks again later", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const broken of ["rejects", "never says", "has no version"]) {
    const info = { image: "", labels: {} };
    const { container, calls } = fakeContainer({
      running: true,
      ...(broken === "never says" && { info }),
    });
    const { inspect } = container;
    if (broken === "rejects")
      container.inspect = async () => {
        throw new Error("inspect failed");
      };
    const chat = object(container, broken === "has no version" ? "" : "v2");
    assert.equal((await open(chat)).status, 200, broken);
    assert.equal((await open(chat)).status, 200, broken);
    assert.ok(!calls.includes("signal 15"), broken);
    if (broken === "has no version") continue;
    container.inspect = inspect;
    container.info = { image: "image", labels: { version: "v1" } };
    t.mock.timers.tick(9_999);
    await open(chat);
    assert.ok(!calls.includes("signal 15"), broken);
    t.mock.timers.tick(1);
    await open(chat);
    assert.ok(calls.includes("signal 15"), broken);
    assert.deepEqual(container.info.labels, { version: "v2" });
  }
});

test("an old container that won't finish is stopped after 20 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { container, calls } = fakeContainer({ running: true });
  const signalled = new Promise((resolve) => (container.onSignal = resolve));
  container.destroy = async () => {
    calls.push("destroy");
    container.exit(new Error("killed"));
  };
  const response = open(object(container, "v2"));
  await signalled;
  t.mock.timers.tick(19_999);
  await new Promise(setImmediate);
  assert.deepEqual(calls, ["intercept", "inspect", "signal 15"]);
  t.mock.timers.tick(1);
  assert.equal((await response).status, 200);
  assert.deepEqual(calls.slice(3), ["destroy", ...REPLACED]);
});

test("an old container that fails while stopping still counts as stopped", async () => {
  const { container, calls } = fakeContainer({ running: true });
  container.onSignal = () => container.exit(new Error("exit code 1"));
  assert.equal((await open(object(container, "v2"))).status, 200);
  assert.deepEqual(calls.slice(2), ["signal 15", ...REPLACED]);
});

test("nothing starts until the old container has stopped", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const how of ["rejects", "does nothing"]) {
    const { container, calls } = fakeContainer({ running: true });
    const { destroy } = container;
    container.signal = () => {
      throw new Error("signal failed");
    };
    container.destroy = async () => {
      calls.push("tried");
      if (how === "rejects") throw new Error("destroy failed");
    };
    const chat = object(container, "v2");
    assert.equal((await open(chat)).status, 503, how);
    assert.equal((await open(chat)).status, 503, how);
    assert.deepEqual(calls, ["intercept", "inspect", "tried"], how);
    container.destroy = destroy;
    t.mock.timers.tick(10_000);
    assert.equal((await open(chat)).status, 200, how);
    assert.deepEqual(calls.slice(3), ["inspect", "destroy", ...REPLACED], how);
  }
});

test("a new container that never gets healthy is stopped, then retried", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { container, calls } = fakeContainer();
  container.healthy = false;
  const chat = object(container);
  assert.equal((await open(chat)).status, 503);
  assert.deepEqual(calls, [...REPLACED, "destroy"]);
  container.healthy = true;
  assert.equal((await open(chat)).status, 503, "waits before the next try");
  t.mock.timers.tick(10_000);
  assert.equal((await open(chat)).status, 200);
  assert.deepEqual(calls, [...REPLACED, "destroy", ...REPLACED]);
});

test("a new container that exits at once isn't started in a loop", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { container, calls } = fakeContainer();
  const { start } = container;
  container.start = (options) => {
    start(options);
    container.exit();
  };
  const chat = object(container);
  for (let i = 0; i < 5; i++) assert.equal((await open(chat)).status, 503);
  assert.deepEqual(calls, REPLACED);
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

test("every environment redacts OAuth callback queries and replaces containers", async () => {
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
  // Neither is inherited, and without them a deploy may not replace the
  // running container, or not for 5 minutes.
  for (const env of [config, ...Object.values(config.env)]) {
    assert.deepEqual(env.version_metadata, { binding: "CF_VERSION_METADATA" });
    assert.deepEqual(env.durable_objects.code_update_strategy, {
      mode: "deferred",
      max_delay: 30,
    });
  }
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

// The container deliberately accepts everything, as if it were still ON.
async function edge(flag, path, init = {}, extra = {}) {
  const calls = [];
  const request = new Request(env.APP_ORIGIN + path, init);
  const response = await worker.fetch(request, {
    ...env,
    CHAT_EVENT_GRANTS: flag,
    ...extra,
    CHAT_CONTAINER: {
      getByName(name) {
        assert.equal(name, "atagents");
        return {
          async fetch(req) {
            calls.push({
              url: req.url,
              auth: req.headers.get("authorization"),
              body: await req.text(),
            });
            return new Response(null, { status: 204 });
          },
        };
      },
    },
  });
  return { response, calls };
}
const form = (body) => ({ method: "POST", body: new URLSearchParams(body) });
const eventAuth = { headers: { authorization: "bEaReR evt.synthetic" } };
const stream = "/mcp/events?room=example";
test("only exact ON forwards new event streams and grant requests", async () => {
  for (const flag of [undefined, "0", "true", "1"]) {
    for (const [path, init] of [
      [stream, eventAuth],
      ["/authorize?scope=chat%3Aevents"],
      ["/Authorize/?room="],
      ["/authorize?scope=chat&scope=openid+chat%3Aevents"],
      ["/authorize", form("scope=chat%3Aevents")],
      ["/authorize", form("room=space")],
      ["/token?room=x", form("grant_type=refresh_token")],
      ["/token?code=evt.fixture"],
      ["/TOKEN/", form("code=normal&%63ode=%65vt%2Efixture")],
      ["/token", form("scope=chat+chat%3Aevents")],
      ["/token", form("grant_type=authorization_code&code=evt.synthetic")],
    ]) {
      const { response, calls } = await edge(flag, path, init);
      assert.equal(response.status, flag === "1" ? 204 : 403);
      assert.equal(calls.length, flag === "1" ? 1 : 0);
    }
  }
});
test("event bearers cannot reach tools, public assets or other methods even ON", async () => {
  for (const flag of ["0", "1"])
    for (const path of [
      "/security.txt",
      "/mcp",
      "/api/session",
      "/authorize",
      "/token",
      "/mcp/events",
    ]) {
      const { response, calls } = await edge(flag, path, {
        ...eventAuth,
        method: path === "/mcp/events" ? "POST" : "GET",
      });
      assert.equal(response.status, 403);
      assert.deepEqual(calls, []);
    }
});
test("ordinary OAuth, tools, room streams and form revocation survive either flag", async () => {
  for (const flag of [undefined, "1"]) {
    for (const [path, init] of [
      ["/authorize?scope=chat&state=evt.example", {}],
      [
        "/authorize",
        form("scope=chat&state=a%2Bb&redirect_uri=https%3A%2F%2Fclient.test"),
      ],
      [
        "/token",
        form("grant_type=authorization_code&code=standard&code_verifier=a%2Bb"),
      ],
      [
        "/token",
        form("grant_type=refresh_token&refresh_token=plain&scope=chat"),
      ],
      ["/revoke", form("client_id=test&token=evt.synthetic")],
      [
        "/mcp",
        {
          method: "POST",
          headers: { authorization: "Bearer standard" },
          body: "{}",
        },
      ],
      [stream, { headers: { authorization: "Bearer standard" } }],
      ["/.well-known/oauth-authorization-server", {}],
    ]) {
      const { response, calls } = await edge(flag, path, init);
      assert.equal(response.status, 204);
      assert.deepEqual(calls, [
        {
          url: env.APP_ORIGIN + path,
          auth: init.headers?.authorization ?? null,
          body: String(init.body ?? ""),
        },
      ]);
    }
  }
});
test("OFF refuses unreadable or oversized OAuth forms without forwarding", async () => {
  for (const init of [
    { ...form("code=evt.x"), headers: { "content-encoding": "gzip" } },
    { method: "POST", body: JSON.stringify({ room: "x" }) },
    form("x=" + "x".repeat(102400)),
    {
      method: "POST",
      body: new Uint8Array([255]),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    },
  ]) {
    const { response, calls } = await edge(undefined, "/token", init);
    assert.equal(response.status, 403);
    assert.deepEqual(calls, []);
  }
});

test("OFF checks the complete streamed form and preserves ordinary bytes", async () => {
  for (const [prefix, status] of [
    ["evt.", 403],
    ["ordinary.", 204],
  ]) {
    const chunks = [
      "grant_type=authorization_code&co",
      "de=" + prefix[0],
      prefix.slice(1) + "abc",
    ];
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks)
          controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const { response, calls } = await edge("0", "/token", {
      method: "POST",
      body,
      duplex: "half",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
    });
    assert.equal(response.status, status);
    if (status === 403) assert.deepEqual(calls, []);
    else assert.equal(calls[0].body, chunks.join(""));
  }
});

test("the container hears of reactions only when they're set", async () => {
  for (const value of [undefined, "read"]) {
    const { container } = fakeContainer();
    let started;
    container.start = (options) => {
      started = options.env;
      container.running = true;
    };
    const chat = new ChatContainer(
      { container, exports: { StateGateway: gateway } },
      { ...env, ...(value && { CHAT_REACTIONS: value }) },
    );
    await open(chat);
    assert.equal(started.CHAT_REACTIONS, value);
    assert.equal("CHAT_REACTIONS" in started, Boolean(value));
  }
});

// The container answers everything here too, as if it were still at `write`.
test("the Worker holds reactions to its own step, whatever the container has", async () => {
  const at = "/api/room/reactions";
  const post = { method: "POST", body: "{}" };
  const reads = [[at + "?room=x"], [at.toUpperCase() + "/"]];
  reads.push([at, { method: "HEAD" }]);
  const writes = [
    [at, post],
    ["/API/room/Reactions/?room=x", post],
    [at, { method: "PUT" }],
    ["/connect/reactions", post],
    ["/Connect/Reactions/", post],
  ];
  const others = [
    ["/api/room/messages", post],
    ["/api/room/events?room=x"],
    ["/connect/participant", post],
    ["/api/room/reactionsx"],
    ["/oauth/callback?code=x"],
  ];
  for (const stage of [undefined, "", "scope", "read", "write", "WRITE", "1"]) {
    const check = async (cases, allowed) => {
      for (const [path, init] of cases) {
        const { response, calls } = await edge(undefined, path, init, {
          CHAT_REACTIONS: stage,
        });
        const label = [stage, init?.method, path].join(" ");
        assert.equal(calls.length, allowed ? 1 : 0, label);
        assert.equal(response.status, allowed ? 204 : 404, label);
        if (!allowed)
          assert.equal((await response.json()).error, "ReactionsOff", label);
      }
    };
    await check(reads, ["read", "write"].includes(stage));
    await check(writes, stage === "write");
    await check(others, true);
  }
});

test("the Worker and the app agree on what each step allows", async () => {
  const { reactionStage } = await import("../src/reactions.js");
  for (const stage of [undefined, "", "scope", "read", "write", "WRITE", "1"]) {
    const { read, write } = reactionStage(stage);
    for (const [method, allowed] of [
      ["GET", read],
      ["POST", write],
    ]) {
      const { calls } = await edge(
        undefined,
        "/api/room/reactions",
        { method },
        { CHAT_REACTIONS: stage },
      );
      assert.equal(calls.length === 1, allowed, stage + " " + method);
    }
  }
});
