import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { sealedStore } from "../src/oauth.js";
import { expiringStore, nonce } from "../src/store.js";
import { PARTICIPANT } from "../src/scopes.js";
import {
  connectionName,
  prepareConnection,
  boundStore,
} from "../src/participant-binding.js";
const jwk = () =>
  generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
    format: "jwk",
  });
async function fixture() {
  const raw = expiringStore(60000);
  const store = sealedStore(raw, randomBytes(32));
  const agent = "did:plc:" + "a".repeat(24),
    issuer = "https://pds.example",
    id = "iris:" + nonce();
  const name = connectionName(id, agent);
  const row = {
    dpopJwk: jwk(),
    tokenSet: {
      sub: agent,
      iss: issuer,
      aud: issuer,
      token_type: "DPoP",
      scope: PARTICIPANT,
      access_token: nonce(),
      refresh_token: nonce(),
      expires_at: new Date(Date.now() + 60000).toISOString(),
    },
  };
  await store.set(name, row);
  const oauth = await prepareConnection(store, { id, agent, issuer });
  const opts = { id, agent, issuer, oauth };
  return {
    name,
    raw,
    store,
    agent,
    row,
    opts,
    open: (patch = {}) => boundStore(store, { ...opts, ...patch }),
  };
}
test("exact sealed approval only, no plaintext fallback or DID lookup", async () => {
  const { open, name, raw, store, row, agent } = await fixture();
  assert.throws(() => open({ id: "participant" }));
  await assert.rejects(open().get("did:plc:" + "b".repeat(24)));
  await assert.rejects(open({ id: "iris:" + nonce() }).get(agent));
  await assert.rejects(open({ oauth: nonce() }).get(agent));
  await store.set(name, { ...row, dpopJwk: jwk() });
  await assert.rejects(open().get(agent));
  raw.set(name, row);
  await assert.rejects(open().get(agent));
});
test("reject scope drift, wrong subject, issuer, audience and unbound tokens", async () => {
  const { open, name, store, row, agent } = await fixture();
  for (const patch of [
    { scope: PARTICIPANT + " transition:generic" },
    { scope: PARTICIPANT + " repo:*" },
    { scope: PARTICIPANT + "&action=update" },
    { scope: "atproto" },
    { iss: "https://other.example" },
    { aud: "https://other.example" },
    { sub: "other" },
    { token_type: "Bearer" },
    { expires_at: null },
  ]) {
    await store.set(name, { ...row, tokenSet: { ...row.tokenSet, ...patch } });
    await assert.rejects(open().get(agent));
  }
});
test("rotation preserves binding and cannot overwrite a disconnect or replacement", async () => {
  const { open, name, store, row, agent } = await fixture();
  const a = open(),
    b = open();
  const next = await a.get(agent);
  await b.get(agent);
  next.tokenSet.access_token = nonce();
  await a.set(agent, next);
  await assert.rejects(b.set(agent, row));
  assert.deepEqual(await a.get(agent), next);
  await store.del(name);
  await assert.rejects(a.set(agent, row));
  await assert.rejects(open().get(agent));
  await store.set(name, row);
  await b.get(agent);
  const replacement = { ...row, dpopJwk: jwk() };
  await store.set(name, replacement);
  await assert.rejects(b.del(agent));
  assert.deepEqual(await store.get(name), replacement);
});
test("an absent or noncanonical issuer cannot form a commitment", async () => {
  const { store, row, name, opts } = await fixture();
  for (const issuer of [
    undefined,
    null,
    "",
    "http://pds.example",
    "https://user@pds.example",
    "https://pds.example/path",
  ]) {
    await store.set(name, {
      ...row,
      tokenSet: { ...row.tokenSet, iss: issuer, aud: issuer },
    });
    await assert.rejects(prepareConnection(store, { ...opts, issuer }));
  }
});

import { participantPath } from "../src/participant-binding.js";
test("bound transport accepts only relative participant Spaces XRPC", () => {
  const path = "/xrpc/com.atproto.space.getRecord?space=a";
  assert.equal(participantPath(path, "GET"), path);
  assert.equal(
    participantPath("/xrpc/com.atproto.space.createRecord", "POST"),
    "/xrpc/com.atproto.space.createRecord",
  );
  for (const bad of [
    "https://other.invalid" + path,
    "//other.invalid" + path,
    "/\\other.invalid" + path,
    "/xrpc/com.atproto.server.getServiceAuth",
    "/xrpc/com.atproto.space.putRecord",
    "/xrpc/com.atproto.space.getRecord/../com.atproto.server.getServiceAuth",
    new URL(path, "https://other.invalid"),
  ]) {
    for (const method of ["GET", "POST"])
      assert.throws(() => participantPath(bad, method));
  }
  assert.throws(() => participantPath(path, "POST"));
});

test("independent clients cannot rotate the same connection concurrently", async () => {
  const { open, agent, row } = await fixture();
  const one = open(),
    two = open();
  const rotated = {
    ...row,
    tokenSet: { ...row.tokenSet, refresh_token: nonce() },
  };
  await one.exclusive(async () => {
    await one.get(agent);
    await assert.rejects(
      two.exclusive(() => assert.fail("entered twice")),
      /unavailable/,
    );
    await one.set(agent, rotated);
  });
  await two.exclusive(async () =>
    assert.deepEqual(await two.get(agent), rotated),
  );
});
test("lost rotation and concurrent disconnect never restore a spent token", async () => {
  for (const disconnect of [false, true]) {
    const { open, agent, name, store } = await fixture();
    const one = open();
    await assert.rejects(
      one.exclusive(async () => {
        await one.get(agent);
        if (disconnect) await store.del(name);
        else throw Error("ambiguous rotation");
      }),
    );
    await assert.rejects(open().get(agent));
  }
});

import { restoreParticipant } from "../src/oauth.js";
test("two wrappers queue live checks and never forward service auth", async () => {
  const { store, opts, agent } = await fixture();
  let calls = 0;
  const restore = async (_, exact) => ({
    fetchHandler: async () =>
      exact.exclusive(async () => {
        calls++;
        await exact.get(agent);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return calls;
      }),
  });
  const [one, two] = await Promise.all(
    [1, 2].map(() => restoreParticipant(store, opts, restore)),
  );
  for (const bad of [
    "/xrpc/com.atproto.server.getServiceAuth",
    "https://other.invalid/xrpc/com.atproto.space.getRecord",
    "//other.invalid/xrpc/com.atproto.space.getRecord",
  ])
    await assert.rejects(one.fetchHandler(bad, { method: "GET" }));
  assert.equal(calls, 0);
  assert.deepEqual(
    await Promise.all(
      [one, two].map((s) =>
        s.fetchHandler("/xrpc/com.atproto.space.getRecord", { method: "GET" }),
      ),
    ),
    [1, 2],
  );
});
test("expired claim removed on use without reviving spent token", async () => {
  const { store, name, open, agent } = await fixture();
  await store.set(name, { claim: "lost", claimedAt: Date.now() });
  await assert.rejects(open().get(agent));
  assert.equal((await store.get(name)).claim, "lost");
  await store.set(name, { claim: "lost", claimedAt: Date.now() - 60001 });
  await assert.rejects(open().get(agent));
  assert.equal(await store.get(name), undefined);
});
