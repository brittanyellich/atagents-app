import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createApp } from "../src/app.js";
import { irisPhone } from "../scripts/iris-phone.mjs";
import { liveIris } from "../src/iris.js";
import { PARTICIPANT, OWNER_SETUP } from "../src/scopes.js";

const origin = "https://atagents.chat",
  pds = "https://pds.crate.social",
  did = "did:plc:" + "a".repeat(24);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
async function setup(
  t,
  config = { did, publicKey, pds },
  redirect = pds + "/oauth/authorize",
) {
  let outage = false;
  let state,
    purpose,
    subject = did,
    request;
  const atproto = {
    async authorize(actor, options) {
      assert.equal(actor, did);
      assert.equal(options.scope, PARTICIPANT);
      ({ state, purpose } = options);
      return new URL(redirect);
    },
    async callback(_, accepts) {
      if (!(await accepts(state))) throw Error();
      return { purpose, did: subject };
    },
    async restore() {
      return {
        getTokenInfo: async () => ({
          sub: did,
          iss: pds,
          aud: pds,
          scope: PARTICIPANT,
        }),
        fetchHandler: async () =>
          outage ? new Response(null, { status: 503 }) : Response.json({ did }),
      };
    },
  };
  const app = createApp({ origin, rooms: {}, atproto, iris: config });
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  t.after(() => server.close());
  const send = (url, init = {}) => {
    const target = new URL(url, origin);
    assert.equal(target.origin, origin);
    if (target.pathname.endsWith("/request")) request = init;
    return fetch(
      "http://127.0.0.1:" + server.address().port + target.pathname,
      { redirect: "manual", ...init },
    );
  };
  const start = async (key = privateKey) =>
    irisPhone({ did, privateKey: key, send });
  const open = (id, site = origin) =>
    send("/oauth/iris/open", {
      method: "POST",
      headers: { Origin: site },
      body: new URLSearchParams({ id, redirect_uri: "https://other.example" }),
    });
  const finish = (cookie) =>
    send("/oauth/callback", {
      headers: { Cookie: cookie, accept: "text/html" },
    });
  return {
    start,
    send,
    open,
    finish,
    outage: (value) => {
      outage = value;
    },
    wrong: () => {
      subject = "did:plc:" + "b".repeat(24);
    },
    replay: () => send("/oauth/iris/request", request),
  };
}
test("no pilot endpoints without pins", async (t) => {
  const { send } = await setup(t, null);
  assert.equal((await send("/oauth/iris")).status, 404);
});
test("only the signed host collects once. Link previews, forged proofs and callbacks cannot consume it", async (t) => {
  const { start, send, open, finish, replay, outage } = await setup(t);
  await assert.rejects(start(generateKeyPairSync("ed25519").privateKey));
  const host = await start();
  const id = new URL(host.link).hash.slice(1);
  assert.equal((await replay()).status, 403);
  const page = await send(host.link);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.ok(!(await page.text()).includes(id));
  assert.equal((await open(id, "https://other.example")).status, 403);
  const r = await open(id);
  assert.equal(r.headers.get("location"), pds + "/oauth/authorize");
  const cookie = r.headers.get("set-cookie").split(";")[0];
  assert.notEqual((await finish("")).status, 200);
  const approved = await finish(cookie);
  assert.equal(approved.status, 200);
  assert.equal(approved.headers.get("location"), null);
  const message = await approved.text();
  assert.equal(message.includes(id), false);
  assert.match(message, /Iris approved.*Press Enter.*Terminal/);
  assert.doesNotMatch(message, /Paseo/);
  assert.notEqual((await finish(cookie)).status, 200);
  assert.equal(
    (
      await send("/oauth/iris/collect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, verifier: "a".repeat(43) }),
      })
    ).status,
    404,
  );
  outage(true);
  await assert.rejects(host.collect());
  outage(false);
  const results = await Promise.allSettled([host.collect(), host.collect()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(host.collect());
  await assert.rejects(host.fetch("https://other.example/mcp"));
});
test("mismatched agent, foreign issuer and expired handoff fail closed", async (t) => {
  const x = await setup(t);
  const host = await x.start();
  const r = await x.open(new URL(host.link).hash.slice(1));
  x.wrong();
  assert.equal(
    (await x.finish(r.headers.get("set-cookie").split(";")[0])).status,
    403,
  );
  await assert.rejects(host.collect());
  const y = await setup(
    t,
    { did, pds, publicKey },
    "https://other.example/oauth/authorize",
  );
  assert.equal(
    (await y.open(new URL((await y.start()).link).hash.slice(1))).status,
    403,
  );
  const waiting = await x.start();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 301000);
  assert.equal((await x.open(new URL(waiting.link).hash.slice(1))).status, 403);
});
test("never use a wider grant or the wrong PDS for liveness", async () => {
  for (const change of [
    { scope: OWNER_SETUP + " " + PARTICIPANT },
    { iss: "https://other.example" },
    { aud: "https://other.example" },
    { expired: true },
  ]) {
    const atproto = {
      restore: async () => ({
        getTokenInfo: async () => ({
          scope: PARTICIPANT,
          iss: pds,
          aud: pds,
          sub: did,
          ...change,
        }),
        fetchHandler: async () =>
          outage ? new Response(null, { status: 503 }) : Response.json({ did }),
      }),
    };
    await assert.rejects(liveIris({ did, pds }, atproto, "iris:sample", did));
  }
});
