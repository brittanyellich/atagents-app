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

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { commitment } from "../src/participant-binding.js";
test("shared compact commitment with RFC 7638 P-256 thumbprint", () => {
  const v = JSON.parse(
    readFileSync(
      new URL("./fixtures/participant-commitment-v1.json", import.meta.url),
      "utf8",
    ),
  );
  const hash = (x) => createHash("sha256").update(x).digest("base64url");
  assert.equal(hash(JSON.stringify(v.jwk)), v.jkt);
  assert.equal(
    JSON.stringify([
      "chat-participant-connection/v1",
      v.id,
      v.agent,
      v.issuer,
      v.jkt,
    ]),
    v.bytes,
  );
  assert.equal(hash(v.bytes), v.oauth);
  // Synthetic public generator point. Scalar one is for this fixture only.
  const d = Buffer.alloc(32);
  d[31] = 1;
  assert.equal(
    commitment(v.id, v.agent, v.issuer, {
      dpopJwk: { ...v.jwk, d: d.toString("base64url") },
    }),
    v.oauth,
  );
});
test("undated claims are retired and caller cancellation survives the deadline", async () => {
  const { store, opts, agent, name, open } = await fixture();
  let signal;
  const wrapper = await restoreParticipant(store, opts, async () => ({
    fetchHandler: async (_, init) => {
      signal = init.signal;
    },
  }));
  const caller = new AbortController();
  await wrapper.fetchHandler("/xrpc/com.atproto.space.getRecord", {
    method: "GET",
    signal: caller.signal,
  });
  assert.notEqual(signal, caller.signal);
  caller.abort();
  assert.equal(signal.aborted, true);
  await store.set(name, { claim: "undated" });
  await assert.rejects(open().get(agent));
  assert.equal(await store.get(name), undefined);
});

test("malformed claim dates retire the claim without restoring it", async () => {
  const { store, name, open, agent } = await fixture();
  for (const claimedAt of [
    null,
    "123",
    false,
    1.25,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    await store.set(name, { claim: "lost", claimedAt });
    await assert.rejects(open().get(agent));
    assert.equal(await store.get(name), undefined);
  }
});

test("bound SDK retries share one deadline and the next call gets a new one", async (t) => {
  const { store, opts } = await fixture();
  const budgets = [];
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms !== 30000) return original(ms);
    const controller = new AbortController();
    budgets.push(controller);
    return controller.signal;
  });
  let calls = 0;
  const wrapper = await restoreParticipant(
    store,
    opts,
    async (_id, _exact, _agent, wrap) => {
      const send = wrap(async (_input, { signal }) => {
        calls++;
        if (calls === 2) {
          budgets.at(-1).abort();
          assert.equal(signal.aborted, true);
        }
      });
      await send("https://pds.example/discovery");
      return {
        fetchHandler: async () => {
          await send("https://pds.example/token", {
            signal: new AbortController().signal,
          });
          await send("https://pds.example/token");
        },
      };
    },
  );
  const get = () =>
    wrapper.fetchHandler("/xrpc/com.atproto.space.getRecord", {
      method: "GET",
    });
  await assert.rejects(get(), /Participant connection unavailable/);
  assert.equal(calls, 2);
  await get();
  assert.equal(calls, 4);
  assert.equal(budgets.length, 3);
});

import { OAuthSession } from "@atproto/oauth-client-node";
import { JoseKey } from "@atproto/jwk-jose";
import { bindParticipant } from "../src/oauth.js";
import { createPublicKey, verify } from "node:crypto";

test("participant proof uses the exact sealed SDK key, POST and PDS path", async () => {
  const { store, opts, row, agent } = await fixture();
  const digest = nonce(),
    target = opts.issuer + "/account/chat/participant/" + digest;
  let calls = 0;
  const restore = async (id, exact, did, wrap) => {
    assert.equal(id, opts.id);
    assert.equal(did, agent);
    const { dpopJwk } = await exact.get(did);
    const server = {
      dpopKey: await JoseKey.fromJWK(dpopJwk),
      serverMetadata: { dpop_signing_alg_values_supported: ["ES256"] },
      runtime: {
        sha256: (value) =>
          createHash("sha256").update(value).digest("base64url"),
      },
      dpopNonces: new Map(),
    };
    return new OAuthSession(
      server,
      did,
      { getSession: () => exact.get(did) },
      wrap(async (request) => {
        calls++;
        assert.equal(request.url, target);
        assert.equal(request.method, "POST");
        assert.equal(request.redirect, "error");
        assert.deepEqual(await request.json(), { connection: opts.id });
        const [h, p, s] = request.headers.get("dpop").split(".");
        const claims = JSON.parse(Buffer.from(p, "base64url"));
        assert.equal(claims.htu, target);
        assert.equal(claims.htm, "POST");
        assert.equal(
          claims.ath,
          createHash("sha256")
            .update(row.tokenSet.access_token)
            .digest("base64url"),
        );
        assert.ok(
          verify(
            "sha256",
            Buffer.from(h + "." + p),
            {
              key: createPublicKey({ key: row.dpopJwk, format: "jwk" }),
              dsaEncoding: "ieee-p1363",
            },
            Buffer.from(s, "base64url"),
          ),
        );
        return new Response(null, { status: 204 });
      }),
    );
  };
  for (const bad of [
    undefined,
    digest + "?q=x",
    digest + "#x",
    "//other.example",
    nonce().slice(0, 42) + "!",
  ])
    await assert.rejects(bindParticipant(store, opts, bad, restore));
  await assert.rejects(
    bindParticipant(store, { ...opts, id: "iris:" + nonce() }, digest, restore),
  );
  assert.equal(calls, 0);
  assert.equal(await bindParticipant(store, opts, digest, restore), true);
  assert.equal(calls, 1);
});

test("binding rejects redirects, ambiguous status and replacement mid-request", async () => {
  const { store, name, row, opts } = await fixture();
  for (const status of [200, 301, 307, 401, 500])
    await assert.rejects(
      bindParticipant(store, opts, nonce(), async () => ({
        fetchHandler: async () => new Response(null, { status }),
      })),
    );
  await assert.rejects(
    bindParticipant(store, opts, nonce(), async () => ({
      fetchHandler: async () => {
        await store.set(name, { ...row, dpopJwk: jwk() });
        return new Response(null, { status: 204 });
      },
    })),
  );
});

test("caller abort during refresh preserves the rotated token and cancels only the resource", async () => {
  const { store, opts, agent, name, row, open } = await fixture();
  const caller = new AbortController(),
    rotated = nonce();
  let refreshSignal, resourceSignal;
  const wrapper = await restoreParticipant(
    store,
    opts,
    async (_id, exact, _agent, wrap) => ({
      async getTokenInfo() {
        const next = await exact.get(agent);
        await wrap(async (_, { signal }) => {
          refreshSignal = signal;
          caller.abort();
          signal.throwIfAborted();
        })("https://pds.example/token");
        next.tokenSet.refresh_token = rotated;
        next.tokenSet.expires_at = new Date(Date.now() + 60000).toISOString();
        await exact.set(agent, next);
      },
      async fetchHandler(_, { signal }) {
        resourceSignal = signal;
        signal.throwIfAborted();
        return "ok";
      },
    }),
  );
  await store.set(name, {
    ...row,
    tokenSet: {
      ...row.tokenSet,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    },
  });
  const path = "/xrpc/com.atproto.space.getRecord";
  await assert.rejects(
    wrapper.fetchHandler(path, { method: "GET", signal: caller.signal }),
  );
  assert.equal(refreshSignal.aborted, false);
  assert.equal(resourceSignal.aborted, true);
  assert.equal((await open().get(agent)).tokenSet.refresh_token, rotated);
  assert.equal(await wrapper.fetchHandler(path, { method: "GET" }), "ok");
});

test(
  "queued abort returns before the active call ends without letting later calls jump the queue",
  { timeout: 3000 },
  async () => {
    const { store, opts } = await fixture();
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    let count = 0;
    const wrapper = await restoreParticipant(store, opts, async () => ({
      async fetchHandler() {
        const n = ++count;
        if (n === 1) {
          entered.resolve();
          await release.promise;
        }
        return n;
      },
    }));
    const get = (signal) =>
      wrapper.fetchHandler("/xrpc/com.atproto.space.getRecord", {
        method: "GET",
        signal,
      });
    const first = get();
    await entered.promise;
    const caller = new AbortController();
    const second = get(caller.signal);
    caller.abort();
    await assert.rejects(second, /Participant connection unavailable/);
    const third = get();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(count, 1);
    release.resolve();
    assert.deepEqual(await Promise.all([first, third]), [1, 2]);
  },
);
