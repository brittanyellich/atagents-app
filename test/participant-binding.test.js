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
