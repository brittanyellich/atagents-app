import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { cloudStore } from "../src/cloud-store.js";

process.env.ATPROTO_SIGNING_JWK ??= JSON.stringify({ d: "s".repeat(43) });
import { createAtproto } from "../src/oauth.js";
import { createRooms } from "../src/rooms.js";
import { MAX_TTL, expiringStore } from "../src/store.js";

// Regression: rooms-known and agent-accounts asked for 365 days, which the
// OAuthState Durable Object refuses (101 days max), so creating a room on
// production returned a 500 after the PDS had already created it.
test("every store the app uses fits the Durable Object's TTL limit", () => {
  const ttls = new Map();
  const store = (name, ttl) => {
    ttls.set(name, ttl);
    return expiringStore(ttl);
  };
  const atproto = createAtproto("http://127.0.0.1", { store });
  createApp({
    origin: "http://127.0.0.1",
    atproto,
    rooms: createRooms({ grants: atproto, spaces: {}, store, resolve() {} }),
    store,
  });
  for (const name of ["rooms-known", "agents-of", "pds-sessions"])
    assert.ok(ttls.has(name), name);
  for (const [name, ttl] of ttls)
    assert.ok(ttl > 0 && ttl <= MAX_TTL, name + " TTL " + ttl);
});

test("stores refuse a TTL the Durable Object would reject", () => {
  assert.throws(() => expiringStore(365 * 86400_000), RangeError);
  assert.throws(() => cloudStore("rooms-known", 365 * 86400_000), RangeError);
});

test("the cloud store sends an expiry the Durable Object accepts", async () => {
  let sent;
  const store = cloudStore("rooms-known", MAX_TTL, async (_url, init) => {
    sent = JSON.parse(init.body);
    return new Response(null, { status: 204 });
  });
  await store.set("did:plc:alice", ["room"]);
  assert.ok(sent.expires <= Date.now() + 101 * 86400_000);
});

test("the Worker's state gateway allows every store namespace", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const worker = await readFile(
    new URL("../cloudflare/worker.js", import.meta.url),
    "utf8",
  );
  const allowed = new Set(worker.match(/\^\\\/\(([a-z|-]+)\)/)[1].split("|"));
  const src = new URL("../src/", import.meta.url);
  const used = new Set();
  for (const file of await readdir(src)) {
    const text = await readFile(new URL(file, src), "utf8");
    for (const [, name] of text.matchAll(/store\("([a-z-]+)"/g)) used.add(name);
  }
  assert.ok(used.size > 0);
  for (const name of used) assert.ok(allowed.has(name), name);
});

const answering = (status, body) => async () =>
  new Response(body ?? null, { status });

test("a write is acknowledged only by the gateway's 204", async () => {
  await cloudStore("rooms-known", MAX_TTL, answering(204)).set("k", 1);
  for (const fetcher of [
    answering(404),
    answering(200, "{}"),
    answering(201),
    answering(500),
    async () => {
      throw new TypeError("connect ECONNREFUSED secret-host");
    },
  ])
    await assert.rejects(
      cloudStore("rooms-known", MAX_TTL, fetcher).set("k", 1),
      { message: "Session storage unavailable." },
    );
});

test("reads of a missing key and deletes of a gone key stay quiet", async () => {
  assert.equal(
    await cloudStore("rooms-known", MAX_TTL, answering(404)).get("k"),
    undefined,
  );
  assert.equal(
    await cloudStore("rooms-known", MAX_TTL, answering(404)).take("k"),
    undefined,
  );
  assert.deepEqual(
    await cloudStore("rooms-known", MAX_TTL, answering(200, "[1]")).get("k"),
    [1],
  );
  await cloudStore("rooms-known", MAX_TTL, answering(404)).del("k");
  await cloudStore("rooms-known", MAX_TTL, answering(204)).del("k");
  await assert.rejects(
    cloudStore("rooms-known", MAX_TTL, answering(500)).get("k"),
    { message: "Session storage unavailable." },
  );
});

test("raise keeps the later cooldown deadline", async () => {
  const memory = expiringStore(60_000);
  assert.deepEqual(memory.raise("k", { until: 20 }), { until: 20 });
  assert.deepEqual(memory.raise("k", { until: 10 }), { until: 20 });
  assert.deepEqual(memory.raise("k", { until: 30 }), { until: 30 });
  let sent;
  const cloud = cloudStore("space-cooldowns", 60_000, async (_url, init) => {
    sent = init.method;
    return Response.json({ until: 30 });
  });
  assert.deepEqual(await cloud.raise("k", { until: 10 }), { until: 30 });
  assert.equal(sent, "PATCH");
});
