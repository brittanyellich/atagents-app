import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, X509Certificate } from "node:crypto";
import { nonce } from "../src/store.js";
import { approvalPeers } from "../src/owner-adapter.js";

function pair(dir, name) {
  const file = dir + "/" + name;
  writeFileSync(
    file + ".cnf",
    "[req]\ndistinguished_name=dn\nx509_extensions=v3\n[dn]\n[v3]\nbasicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + name,
      "-keyout",
      file + ".key",
      "-out",
      file + ".crt",
      "-config",
      file + ".cnf",
    ],
    { stdio: "ignore" },
  );
  return {
    cert: readFileSync(file + ".crt"),
    key: readFileSync(file + ".key"),
  };
}
async function endpoint(t, dir, name) {
  const client = pair(dir, name + "-client"),
    server = pair(dir, name);
  const calls = [];
  const state = { result: {}, status: 200 };
  const listener = createServer(
    { ...server, requestCert: true, rejectUnauthorized: true, ca: client.cert },
    async (req, res) => {
      assert.equal(req.socket.authorized, true);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push([req.url, JSON.parse(Buffer.concat(chunks))]);
      res.writeHead(state.status, {
        "content-type": "application/json",
        location: "/unexpected",
      });
      res.end(JSON.stringify(state.result));
    },
  );
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => listener.close());
  const pin = createHash("sha256")
    .update(
      new X509Certificate(server.cert).publicKey.export({
        type: "spki",
        format: "der",
      }),
    )
    .digest("base64url");
  return {
    calls,
    state,
    config: {
      origin: "https://127.0.0.1:" + listener.address().port,
      ...client,
      ca: server.cert,
      pin,
    },
  };
}
test("separate pinned mTLS peers, one request per authorization, no fallback", async (t) => {
  const dir = mkdtempSync(tmpdir() + "/chat-peer-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = await endpoint(t, dir, "bridge"),
    b = await endpoint(t, dir, "rp"),
    h = await endpoint(t, dir, "host");
  const { pds, authority } = approvalPeers(a.config, b.config, h.config);
  const digest = nonce(),
    session = nonce(),
    oauth = nonce(),
    family = "a".repeat(32),
    agent = "did:plc:" + "a".repeat(24),
    action = "history";
  const args = { session, action, digest, family, agent, oauth };
  const facts = {
    did: agent,
    digest,
    oauth,
    family,
    expiresAt: Date.now() + 60000,
  };
  await assert.rejects(pds.start({ pickup: nonce(), oauth }));
  assert.equal(a.calls.length, 0);
  a.state.result = { terms: "terms", challenge: "challenge" };
  assert.equal(
    (await pds.start({ ownerTicket: nonce(), pickup: nonce(), oauth })).terms,
    "terms",
  );
  h.state.result = { digest, verified: true };
  assert.equal(
    await pds.verifyHost({ digest, signature: "a".repeat(86) }),
    true,
  );
  assert.deepEqual(h.calls, [
    ["/v1/chat/prove", { digest, signature: "a".repeat(86) }],
  ]);
  assert.equal(a.calls.length, 1);
  assert.throws(() => approvalPeers(a.config, b.config, a.config));
  assert.throws(() => approvalPeers(a.config, b.config));
  a.state.result = { digest, family, oauth, session, epoch: nonce() };
  assert.equal(
    (await pds.redeem({ verifier: nonce(), digest, oauth })).session,
    session,
  );
  assert.deepEqual(Object.keys(a.calls.at(-1)[1]).sort(), [
    "digest",
    "oauth",
    "verifier",
  ]);
  a.state.result = facts;
  assert.equal((await pds.authorize(args)).oauth, oauth);
  assert.deepEqual(a.calls.at(-1), ["/v1/chat/authorize", { session, action }]);
  for (const patch of [
    { family: "b".repeat(32) },
    { digest: nonce() },
    { did: "different" },
    { oauth: nonce() },
    { expiresAt: 0 },
  ]) {
    a.state.result = { ...facts, ...patch };
    await assert.rejects(pds.authorize(args), /Approval adapter unavailable/);
  }
  b.state.result = { signature: "synthetic" };
  assert.equal(await authority.attest("challenge"), "synthetic");
  assert.deepEqual(b.calls, [["/v1/chat/attest", { challenge: "challenge" }]]);
  const before = a.calls.length;
  a.state.status = 307;
  await assert.rejects(pds.authorize(args));
  assert.equal(a.calls.length, before + 1);
  a.state.status = 200;
  a.state.result = { ...facts, extra: "x".repeat(25000) };
  await assert.rejects(pds.authorize(args));
  const count = a.calls.length;
  await assert.rejects(
    approvalPeers(
      { ...a.config, pin: nonce() },
      b.config,
      h.config,
    ).pds.authorize(args),
  );
  await assert.rejects(
    approvalPeers(
      { ...a.config, cert: b.config.cert, key: b.config.key },
      { ...b.config, cert: a.config.cert, key: a.config.key },
      h.config,
    ).pds.authorize(args),
  );
  await assert.rejects(pds.authorize({ ...args, signal: AbortSignal.abort() }));
  assert.equal(a.calls.length, count);
  assert.throws(() => approvalPeers(a.config, a.config, h.config));
  assert.throws(() =>
    approvalPeers(
      { ...a.config, origin: a.config.origin + "/path" },
      b.config,
      h.config,
    ),
  );
});

import { generateKeyPairSync, verify } from "node:crypto";
import { hostEnrollment } from "../scripts/owner-challenge.mjs";
test("host signs only bytes from its pinned peer and returns no proof to the caller", async (t) => {
  const dir = mkdtempSync(tmpdir() + "/enroll-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = await endpoint(t, dir, "host");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const hash = (key) =>
    createHash("sha256")
      .update(key.export({ type: "spki", format: "der" }))
      .digest();
  const receiptCertificate = pair(dir, "receipt").cert;
  const owner = "did:plc:" + "a".repeat(24),
    agent = "did:plc:" + "b".repeat(24),
    issuer = "https://pds.example";
  const pins = {
    owner,
    agent,
    issuer,
    publicKey,
    receiptCertificate,
    receiptPin: hash(
      new X509Certificate(receiptCertificate).publicKey,
    ).toString("base64url"),
  };
  const created = Math.floor(Date.now() / 1000);
  const challenge = JSON.stringify({
    domain: "agent-host-proof/v1",
    issuer,
    owner,
    agent,
    pin: [...hash(publicKey)],
    purpose: "LegacyEnrollment",
    nonce: [...hash(publicKey)],
    commitment: [...hash(publicKey)],
    created,
    expires: created + 300,
  });
  h.state.result = { challenge, verified: true };
  const run = hostEnrollment(pins, privateKey, h.config);
  await assert.rejects(
    hostEnrollment(pins, privateKey, { ...h.config, pin: nonce() })(),
  );
  assert.equal(h.calls.length, 0);
  assert.equal(await run("ignored"), undefined);
  await assert.rejects(run());
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[0], ["/v1/chat/enrollment/challenge", {}]);
  assert.equal(h.calls[1][0], "/v1/chat/enrollment/prove");
  assert.ok(
    verify(
      null,
      Buffer.from(challenge),
      publicKey,
      Buffer.from(h.calls[1][1].signature, "base64url"),
    ),
  );
});
