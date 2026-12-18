import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { cloudStore, signingSecret, stateToken } from "../src/cloud-store.js";
import { sealedStore } from "../src/oauth.js";
import {
  checkPds,
  createSpaces,
  paginate,
  RESPONSE_MAX_BYTES,
} from "../src/spaces.js";
import { expiringStore, MAX_TTL } from "../src/store.js";

const D = "s".repeat(43);
const JWK = JSON.stringify({ kty: "EC", crv: "P-256", x: "x", y: "y", d: D });
const INVALID_KEYS = [
  undefined,
  "",
  "{not json",
  "null",
  JSON.stringify({ kty: "EC", crv: "P-256", x: "x", y: "y" }),
  JSON.stringify({ d: "" }),
  JSON.stringify({ d: 42 }),
  JSON.stringify({ d: "short" }),
  JSON.stringify({ d: "not base64url!".padEnd(43, "!") }),
];

// cloudflare/worker.js with stand-ins for the Workers runtime.
const workerSource = await readFile(
  new URL("../cloudflare/worker.js", import.meta.url),
  "utf8",
);
const { StateGateway, default: worker } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      workerSource.replace(
        'import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";',
        `class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
         class WorkerEntrypoint { constructor(ctx, env) { this.env = env; } }`,
      ),
    ).toString("base64")
);

function gateway(env) {
  const seen = [];
  const state = {
    getByName: () => ({
      fetch: async (request) => {
        seen.push(request);
        return new Response(null, { status: 204 });
      },
    }),
  };
  return {
    gateway: new StateGateway({}, { OAUTH_STATE: state, ...env }),
    seen,
  };
}

const stateUrl =
  "http://atagents-state.internal/pds-sessions/" + "a".repeat(64);

test("the state gateway refuses requests without the container's header", async () => {
  const { gateway: g, seen } = gateway({ ATPROTO_SIGNING_JWK: JWK });
  for (const headers of [{}, { "x-atagents-state": "f".repeat(64) }])
    assert.equal(
      (await g.fetch(new Request(stateUrl, { method: "POST", headers })))
        .status,
      403,
    );
  assert.equal(seen.length, 0);
  const ok = await g.fetch(
    new Request(stateUrl, {
      method: "POST",
      headers: { "x-atagents-state": stateToken(JWK) },
    }),
  );
  assert.equal(ok.status, 204);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.get("x-atagents-state"), null);
});

test("the state gateway fails closed on a missing, malformed or public-only key", async () => {
  // What a hash of an absent `d` would have been: never accepted.
  const predictable = createHash("sha256")
    .update("atagents.chat state-gateway v1\nundefined")
    .digest("hex");
  for (const jwk of INVALID_KEYS) {
    const { gateway: g, seen } = gateway(
      jwk === undefined ? {} : { ATPROTO_SIGNING_JWK: jwk },
    );
    for (const header of ["x", predictable]) {
      const response = await g.fetch(
        new Request(stateUrl, { headers: { "x-atagents-state": header } }),
      );
      assert.equal(response.status, 503, String(jwk));
    }
    assert.equal(seen.length, 0);
    assert.equal(stateToken(jwk), undefined, String(jwk));
    assert.equal(signingSecret(jwk), undefined, String(jwk));
  }
});

test("a rotated signing key changes the gateway token at once", async () => {
  const rotated = JSON.stringify({ d: "r".repeat(43) });
  const env = { ATPROTO_SIGNING_JWK: JWK };
  const { gateway: g } = gateway(env);
  const send = (token) =>
    g.fetch(new Request(stateUrl, { headers: { "x-atagents-state": token } }));
  assert.equal((await send(stateToken(JWK))).status, 204);
  env.ATPROTO_SIGNING_JWK = rotated;
  g.env.ATPROTO_SIGNING_JWK = rotated;
  assert.equal((await send(stateToken(JWK))).status, 403);
  assert.equal((await send(stateToken(rotated))).status, 204);
  g.env.ATPROTO_SIGNING_JWK = JSON.stringify({ kty: "EC" });
  assert.equal((await send(stateToken(rotated))).status, 503);
});

test("the cloud store reads the key per request, not a cached token", async () => {
  const sent = [];
  const saved = process.env.ATPROTO_SIGNING_JWK;
  try {
    process.env.ATPROTO_SIGNING_JWK = JWK;
    const store = cloudStore("rooms-known", MAX_TTL, async (_url, init) => {
      sent.push(init.headers["x-atagents-state"]);
      return new Response(null, { status: 204 });
    });
    await store.del("k");
    const rotated = JSON.stringify({ d: "r".repeat(43) });
    process.env.ATPROTO_SIGNING_JWK = rotated;
    await store.del("k");
    assert.deepEqual(sent, [stateToken(JWK), stateToken(rotated)]);
    process.env.ATPROTO_SIGNING_JWK = JSON.stringify({ kty: "EC" });
    await assert.rejects(store.del("k"), {
      message: "Session storage unavailable.",
    });
    assert.equal(sent.length, 2);
  } finally {
    if (saved === undefined) delete process.env.ATPROTO_SIGNING_JWK;
    else process.env.ATPROTO_SIGNING_JWK = saved;
  }
});

test("the cloud store sends the gateway header and refuses without a key", async () => {
  let headers;
  const store = cloudStore(
    "rooms-known",
    MAX_TTL,
    async (_url, init) => {
      headers = init.headers;
      return new Response(null, { status: 204 });
    },
    stateToken(JWK),
  );
  await store.set("k", 1);
  assert.equal(headers["x-atagents-state"], stateToken(JWK));
  assert.equal(stateToken(undefined), undefined);
  const saved = process.env.ATPROTO_SIGNING_JWK;
  delete process.env.ATPROTO_SIGNING_JWK;
  try {
    let called = false;
    await assert.rejects(
      cloudStore("rooms-known", MAX_TTL, async () => {
        called = true;
      }).get("k"),
      { message: "Session storage unavailable." },
    );
    assert.equal(called, false);
  } finally {
    if (saved !== undefined) process.env.ATPROTO_SIGNING_JWK = saved;
  }
});

test("upstream sessions are sealed with AES-GCM and bound to their key", async () => {
  const inner = expiringStore(60_000);
  const key = randomBytes(32);
  const sessions = sealedStore(inner, key);
  const session = {
    dpopJwk: { d: "secret-dpop" },
    tokenSet: { refresh_token: "rt-1" },
  };
  await sessions.set("owner|did:plc:a", session);
  const raw = inner.get("owner|did:plc:a");
  assert.equal(raw.sealed, "aes-256-gcm/v1");
  assert.ok(!JSON.stringify(raw).includes("secret-dpop"));
  assert.ok(!JSON.stringify(raw).includes("rt-1"));
  assert.deepEqual(await sessions.get("owner|did:plc:a"), session);

  // Moved to another key, tampered with, or opened with another key: missing.
  inner.set("owner|did:plc:b", raw);
  assert.equal(await sessions.get("owner|did:plc:b"), undefined);
  const bytes = Buffer.from(raw.data, "base64url");
  bytes[20] ^= 1;
  inner.set("owner|did:plc:c", { ...raw, data: bytes.toString("base64url") });
  assert.equal(await sessions.get("owner|did:plc:c"), undefined);
  assert.equal(
    await sealedStore(inner, randomBytes(32)).get("owner|did:plc:a"),
    undefined,
  );
  assert.throws(() => sealedStore(inner, undefined));
});

test("sessions stored before sealing still read, and are sealed on write", async () => {
  const inner = expiringStore(60_000);
  inner.set("signin|did:plc:a", { tokenSet: { refresh_token: "old" } });
  const sessions = sealedStore(inner, randomBytes(32));
  assert.deepEqual(await sessions.get("signin|did:plc:a"), {
    tokenSet: { refresh_token: "old" },
  });
  await sessions.set("signin|did:plc:a", {
    tokenSet: { refresh_token: "new" },
  });
  assert.equal(inner.get("signin|did:plc:a").sealed, "aes-256-gcm/v1");
  inner.set("signin|did:plc:b", { tokenSet: {} });
  assert.equal(
    await sealedStore(inner, randomBytes(32), { acceptLegacy: false }).get(
      "signin|did:plc:b",
    ),
    undefined,
  );
});

test("pagination stops on a repeated cursor and refuses endless pages", async () => {
  let calls = 0;
  const repeated = await paginate(async () => {
    calls++;
    return { items: [1], cursor: "same" };
  });
  assert.equal(calls, 2);
  assert.deepEqual(repeated, [1, 1]);
  let n = 0;
  await assert.rejects(
    paginate(async () => ({ items: [n], cursor: String(++n) }), {
      maxPages: 5,
    }),
    { error: "TooManyPages" },
  );
  await assert.rejects(
    paginate(async (c) => ({ items: [1, 2, 3], cursor: (c ?? "") + "x" }), {
      maxItems: 5,
    }),
    { error: "TooManyItems" },
  );
  assert.deepEqual(
    await paginate(async () => ({ items: [], cursor: "more" })),
    [],
  );
});

test("repo hosts on the private .internal network are refused", () => {
  assert.throws(() => checkPds("http://atagents-state.internal/"), {
    error: "ForbiddenHost",
  });
  assert.throws(() => checkPds("https://x.internal./"), {
    error: "ForbiddenHost",
  });
  assert.throws(() => checkPds("ftp://pds.example/"), {
    error: "ForbiddenHost",
  });
  assert.equal(checkPds("https://pds.example/").host, "pds.example");
  assert.throws(() => checkPds("http://pds.example/"), {
    error: "ForbiddenHost",
  });
  assert.equal(
    checkPds("http://127.0.0.1:2583/", { allowHttp: true }).port,
    "2583",
  );
  assert.throws(
    () => checkPds("http://atagents-state.internal/", { allowHttp: true }),
    { error: "ForbiddenHost" },
  );
});

const fakeSession = (response) => ({
  did: "did:plc:me",
  fetchHandler: async () => response(),
});

test("Spaces calls refuse redirects and oversized bodies", async () => {
  const inits = [];
  const spaces = createSpaces({
    resolve: async () => ({ pds: "https://pds.example" }),
    fetch: async (_url, init) => {
      inits.push(init);
      return Response.json({ credential: "c", repos: [] });
    },
  });
  const handled = [];
  const session = {
    did: "did:plc:me",
    fetchHandler: async (_path, init) => {
      handled.push(init);
      return Response.json({ token: "d" });
    },
  };
  const credential = await spaces.authorize(session, "at://s", "did:plc:auth");
  await spaces.listWriters(credential);
  assert.equal(inits.length, 2);
  for (const init of [...inits, ...handled])
    assert.equal(init.redirect, "error");
  assert.equal(handled.length, 1);

  const big = createSpaces({
    resolve: async () => ({ pds: "https://pds.example" }),
    fetch: async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(256 * 1024));
          },
        }),
      ),
  });
  await assert.rejects(big.listWriters(credential), {
    error: "ResponseTooLarge",
  });
  const declared = fakeSession(
    () =>
      new Response("{}", {
        headers: { "content-length": String(RESPONSE_MAX_BYTES + 1) },
      }),
  );
  await assert.rejects(spaces.listSpaces(declared), {
    error: "ResponseTooLarge",
  });

  const internal = createSpaces({
    resolve: async () => ({ pds: "http://atagents-state.internal" }),
    fetch: async () => assert.fail("must not fetch"),
  });
  await assert.rejects(internal.authorize(session, "at://s", "did:plc:x"), {
    error: "ForbiddenHost",
  });
});

async function serve(t, overrides = {}) {
  const atproto = {
    resolve: async (actor) => ({ did: "did:plc:x", handle: actor }),
    authorize: async () => new URL("https://pds.example/authorize"),
    ...overrides,
  };
  const server = createApp({
    origin: "http://127.0.0.1",
    atproto,
    rooms: {},
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${server.address().port}`;
}

test("a malformed /register body gets a short JSON error, no stack", async (t) => {
  const base = await serve(t);
  const response = await fetch(base + "/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{bad",
  });
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.ok(!/node_modules|at \w+ \(|SyntaxError/.test(text), text);
  assert.equal(JSON.parse(text).error, "invalid_request");
});

test("a malformed cookie doesn't crash a request", async (t) => {
  const base = await serve(t);
  const response = await fetch(base + "/api/session", {
    headers: { cookie: "sid=%E0" },
  });
  assert.equal(response.status, 401);
});

test("unauthenticated resolution is bounded per client", async (t) => {
  let resolved = 0;
  const base = await serve(t, {
    resolve: async (actor) => {
      resolved++;
      return { did: "did:plc:x", handle: actor };
    },
  });
  assert.equal(
    (await fetch(base + "/api/resolve?actor=" + "a".repeat(600))).status,
    400,
  );
  let limited;
  for (let i = 0; i < 40 && !limited; i++) {
    const response = await fetch(base + "/api/resolve?actor=a.test");
    if (response.status === 429) limited = response;
  }
  assert.ok(limited, "rate limited");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.ok(resolved <= 30);
});

test("both security.txt routes serve Chat's policy without the container", async () => {
  const env = { APP_ORIGIN: "https://atagents.chat" };
  for (const path of ["/security.txt", "/.well-known/security.txt"]) {
    const url = env.APP_ORIGIN + path;
    const res = await worker.fetch(new Request(url), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(
      await res.text(),
      `Contact: https://github.com/brittanyellich/atagents-app/security/advisories/new
Expires: 2027-12-18T00:00:00.000Z
Preferred-Languages: en
Canonical: https://atagents.chat/.well-known/security.txt
`,
    );
    assert.equal(
      (await worker.fetch(new Request(url, { method: "HEAD" }), env)).body,
      null,
    );
    assert.equal(
      (await worker.fetch(new Request(url, { method: "POST" }), env)).status,
      405,
    );
  }
});
