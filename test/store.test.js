import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { cloudStore } from "../src/cloud-store.js";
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
  for (const name of ["rooms-known", "agent-accounts", "pds-sessions"])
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
