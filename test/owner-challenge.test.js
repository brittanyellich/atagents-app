import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  X509Certificate,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  verify,
  sign,
} from "node:crypto";
import { hostApproval, hostEnrollment } from "../scripts/owner-challenge.mjs";
import fixtureBytes from "./fixtures/chat-approval-v1.json" with { type: "json" };
import { checkChallenge, ownerChallenge } from "../src/owner-challenge.js";
import { expiringStore, nonce } from "../src/store.js";

const sha = (x) => createHash("sha256").update(x).digest();
const bytes = (x) => [...Buffer.from(x, "base64url")];
const policy = "chat-participant-v1:list_rooms,start,history,send";
function senderCert() {
  const dir = mkdtempSync(tmpdir() + "/approval-cert-");
  try {
    const cfg = dir + "/fixture.cnf";
    writeFileSync(
      cfg,
      "[req]\ndistinguished_name=dn\nx509_extensions=v3\n[dn]\n[v3]\nbasicConstraints=critical,CA:FALSE\n",
    );
    return execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "/dev/null",
        "-days",
        "1",
        "-subj",
        "/CN=sender.example",
        "-config",
        cfg,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const receiptCertificate = senderCert();
const receiptPin = sha(
  new X509Certificate(receiptCertificate).publicKey.export({
    type: "spki",
    format: "der",
  }),
).toString("base64url");
function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const owner = "did:plc:" + "a".repeat(24),
    agent = "did:plc:" + "b".repeat(24);
  const issuer = "https://pds.example",
    client = "https://chat.example/client",
    resource = "https://chat.example/mcp",
    redirect = "https://chat.example/callback";
  const pin = [...sha(publicKey.export({ type: "spki", format: "der" }))];
  const pins = {
    owner,
    agent,
    issuer,
    client,
    resource,
    redirect,
    publicKey,
    receiptPin,
    receiptCertificate,
  };
  const connectionId = "iris:" + nonce();
  const oauth = nonce(),
    session = nonce(),
    store = expiringStore(300000);
  const host = hostApproval(pins, privateKey, oauth);
  const rp = generateKeyPairSync("ed25519");
  const result = {
    family: "a".repeat(32),
    oauth,
    epoch: nonce(),
    issuer,
    subject: agent,
    client,
    resource,
    policy,
    session,
  };
  const state = { calls: 0, approved: false, restores: 0, oauth };
  const room = "at:space/" + owner + "/chat.atagents.roomSpace/a";
  const actions = [];
  let admissions = 0,
    writes = 0;
  const spaces = {
    listSpaces: () => ({ spaces: [{ space: room }] }),
    async authorize(grant, uri) {
      admissions++;
      if (state.removed || uri !== room) throw Error("removed");
      return { uri };
    },
    listWriters: () => [],
    listRecords: () => ({ records: [] }),
    createRecord: () => ({ cid: String(++writes) }),
  };
  const pds = {
    authorize({ session: received, action, agent: did, digest, family }) {
      assert.equal(digest, state.digest);
      assert.equal(family, result.family);
      assert.equal(received, session);
      assert.equal(did, agent);
      actions.push(action);
      if (state.stopped) throw Error("stopped");
      return { did: agent, oauth, expiresAt: Date.now() + 60000 };
    },
    start({ pickup, oauth }) {
      const created = Math.floor(Date.now() / 1000),
        expires = created + 300;
      const terms = JSON.stringify({
        pilot: { owner, agent, host_spki_sha256: pin },
        client,
        resource,
        redirect,
        policy,
        id: bytes(nonce()),
        pickup: bytes(pickup),
        oauth_request: bytes(oauth),
        incarnation: bytes(nonce()),
        owner_epoch: "owner-epoch",
        agent_epoch: "agent-epoch",
        created,
        expires,
      });
      const challenge = JSON.stringify({
        domain: "agent-host-proof/v1",
        issuer,
        owner,
        agent,
        pin,
        purpose: "ChatParticipant",
        nonce: bytes(nonce()),
        commitment: [...sha(terms)],
        created,
        expires,
      });
      state.digest = sha(terms).toString("base64url");
      state.challenge = challenge;
      return { challenge, terms };
    },
    verifyHost({ signature, digest }) {
      state.verified = true;
      return (
        digest === state.digest &&
        verify(
          null,
          Buffer.from(state.challenge),
          publicKey,
          Buffer.from(signature, "base64url"),
        )
      );
    },
    redeem(request) {
      state.calls++;
      assert.equal(request.digest, state.digest);
      assert.equal(request.oauth, oauth);
      assert.equal(
        sha(Buffer.from(request.verifier, "base64url")).toString("base64url"),
        host.pickup,
      );
      if (!state.approved) throw Error("No owner consent");
      return { digest: state.digest, ...result };
    },
  };
  const connect = (overrides = {}) =>
    ownerChallenge({
      pins: { ...pins, rpKey: rp.publicKey, ...overrides },
      store: () => store,
      tickets: store,
      connectionId,
      atproto: {
        participantCommitment: () => state.oauth,
        bindParticipant: async (binding, digest) => {
          assert.equal(state.verified, true);
          assert.equal(digest, state.digest);
          assert.deepEqual(binding, { id: connectionId, agent, issuer, oauth });
          state.binds = (state.binds ?? 0) + 1;
          return !state.failBind;
        },
        restoreBound: async (binding) => {
          state.restores++;
          assert.deepEqual(binding, {
            id: connectionId,
            agent,
            issuer,
            oauth: state.oauth,
          });
          return { did: agent };
        },
      },
      pds,
      authority: {
        attest: (challenge) =>
          sign(null, Buffer.from(challenge), rp.privateKey).toString(
            "base64url",
          ),
      },
      spaces,
    });
  const chat = connect();
  const begin = () => chat.begin(host.pickup, oauth);
  return {
    chat,
    host,
    pds,
    begin,
    connect,
    pins,
    state,
    result,
    session,
    room,
    actions,
    spaces,
    counts: () => [admissions, writes],
  };
}

test("one proof and one pickup across instances, even concurrently", async () => {
  const { host, begin, chat, connect, state, room, actions, counts, spaces } =
    fixture();
  const packet = await begin();
  const signature = host.prove(packet);
  assert.throws(() => host.prove(packet));
  const proves = await Promise.allSettled([
    chat.prove(packet.id, signature),
    connect().prove(packet.id, signature),
  ]);
  assert.equal(state.binds, 1);
  assert.equal(proves.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(chat.collect(packet.id, nonce()));
  state.approved = true;
  await host.collect(async (id, verifier) => {
    await assert.rejects(
      connect({ resource: "https://other.example" }).collect(id, verifier),
    );
    const attempts = await Promise.allSettled([
      chat.collect(id, verifier),
      connect().collect(id, verifier),
    ]);
    const successes = attempts.filter((r) => r.status === "fulfilled");
    assert.equal(successes.length, 1);
    const cap = successes[0].value;
    const send = { room, messageId: "id", text: "hello" };
    assert.deepEqual(await cap.invoke("list_rooms"), { rooms: [room] });
    await cap.invoke("start", { room });
    await cap.invoke("history", { room });
    await cap.invoke("send", send);
    assert.deepEqual(actions, ["list_rooms", "start", "history", "send"]);
    assert.deepEqual(counts(), [4, 1]);
    state.removed = true;
    assert.deepEqual(await cap.invoke("list_rooms"), { rooms: [] });
    await assert.rejects(cap.invoke("send", send), { code: "NotMember" });
    state.removed = false;
    const restored = state.restores;
    state.stopped = true;
    await assert.rejects(cap.invoke("send", send), /stopped/);
    assert.deepEqual(counts(), [6, 1]);
    assert.equal(state.restores, restored);
    state.stopped = false;
    spaces.authorize = async () => {
      cap.close();
      return {};
    };
    await assert.rejects(cap.invoke("send", send));
    assert.deepEqual(counts(), [6, 1]);
    cap.close();
  });
  assert.equal(state.calls, 1);
  await assert.rejects(host.collect(chat.collect));
});

test("host rejects substituted intent even with a recomputed commitment", async () => {
  const { host, begin } = fixture();
  const packet = await begin();
  for (const patch of [
    { client: "https://other.example" },
    { redirect: "https://other.example" },
    { resource: "https://other.example" },
    { policy: "admin" },
    { pickup: bytes(nonce()) },
    { oauth_request: bytes(nonce()) },
  ]) {
    const terms = JSON.stringify({ ...JSON.parse(packet.terms), ...patch });
    const challenge = JSON.stringify({
      ...JSON.parse(packet.challenge),
      commitment: [...sha(terms)],
    });
    assert.throws(() => host.prove({ ...packet, terms, challenge }));
  }
  for (const patch of [
    { issuer: "https://other.example" },
    { owner: "other" },
    { agent: "other" },
    { purpose: "LegacyEnrollment" },
    { pin: bytes(nonce()) },
    { created: 1, expires: 301 },
  ]) {
    assert.throws(() =>
      host.prove({
        ...packet,
        challenge: JSON.stringify({
          ...JSON.parse(packet.challenge),
          ...patch,
        }),
      }),
    );
  }
  assert.throws(() => host.prove({ ...packet, terms: packet.terms + " " }));
});

test("wrong signature, wrong receipt key separation and swapped challenges fail closed", async () => {
  const { chat, begin, host, pins, connect } = fixture();
  const a = await begin(),
    b = await begin();
  await assert.rejects(chat.prove(b.id, host.prove(a)));
  const receiptPin = sha(
    pins.publicKey.export({ type: "spki", format: "der" }),
  ).toString("base64url");
  assert.throws(() => connect({ receiptPin }));
  assert.throws(
    () => connect({ rpKey: new X509Certificate(receiptCertificate).publicKey }),
    /Chat approval unavailable/,
  );
  assert.throws(() => connect({ receiptCertificate: senderCert() }));
  assert.throws(() => connect({ receiptCertificate: undefined }));
});

test("failed redemption burns the ticket and wrong callback identity never activates", async () => {
  for (const patch of [
    null,
    { oauth: nonce() },
    { subject: "other" },
    { issuer: "other" },
    { digest: nonce() },
    { client: "other" },
    { resource: "other" },
    { policy: "admin" },
  ]) {
    const { chat, begin, host, state, result } = fixture();
    const packet = await begin();
    await chat.prove(packet.id, host.prove(packet));
    if (patch) {
      state.approved = true;
      Object.assign(result, patch);
    }
    await host.collect(async (id, verifier) => {
      await assert.rejects(chat.collect(id, verifier));
      await assert.rejects(chat.collect(id, verifier));
    });
    assert.equal(state.calls, 1);
  }
});

test("pickup keeps the original expiry even if proof arrives late", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { chat, begin, host, state } = fixture();
  const packet = await begin();
  const signature = host.prove(packet);
  t.mock.timers.tick(299000);
  await chat.prove(packet.id, signature);
  t.mock.timers.tick(1000);
  state.approved = true;
  await assert.rejects(host.collect(chat.collect));
  assert.equal(state.calls, 0);
});

test("vlpds v1 approval bytes match the host commitment exactly", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
  const publicKey = createPublicKey({
    key: Buffer.from(fixtureBytes.spki, "base64url"),
    format: "der",
    type: "spki",
  });
  const pins = {
    publicKey,
    owner: "did:plc:" + "a".repeat(24),
    agent: "did:plc:" + "b".repeat(24),
    issuer: "https://pds.example",
    client: "https://chat.example/client",
    resource: "https://chat.example/mcp",
    redirect: "https://chat.example/callback",
    receiptPin: Buffer.alloc(32, 6).toString("base64url"),
  };
  const check = (config) =>
    checkChallenge(
      config,
      fixtureBytes,
      Buffer.alloc(32, 2).toString("base64url"),
      Buffer.alloc(32, 3).toString("base64url"),
    );
  const { digest, until } = check(pins);
  assert.equal(
    Buffer.from(digest, "base64url").toString("hex"),
    fixtureBytes.digest,
  );
  assert.equal(until, 1700000300);
  for (const redirect of [
    null,
    "not a URL",
    {
      toString() {
        throw Error("unexpected conversion");
      },
    },
  ])
    assert.throws(() => check({ ...pins, redirect }), {
      message: "Chat approval unavailable",
    });
  t.mock.timers.tick(300000);
  assert.throws(() => check(pins));
});

test("bad RP configuration fails before taking an approval", () => {
  const { connect, pins } = fixture();
  for (const rpKey of [
    undefined,
    pins.publicKey,
    generateKeyPairSync("ed25519").privateKey,
  ])
    assert.throws(() => connect({ rpKey }));
});

test("replacement at pickup burns approval and malformed certificate errors are generic", async () => {
  const { chat, host, begin, state, connect } = fixture();
  assert.throws(
    () => connect({ receiptCertificate: "invalid certificate" }),
    /^Error: Chat approval unavailable$/,
  );
  const packet = await begin();
  await chat.prove(packet.id, host.prove(packet));
  state.approved = true;
  state.oauth = nonce();
  await assert.rejects(host.collect(chat.collect));
  assert.equal(state.restores, 0);
});
test("a lost response after commit can retry only the same message under the same id", async () => {
  const { chat, host, begin, state, room, spaces } = fixture();
  const packet = await begin();
  await chat.prove(packet.id, host.prove(packet));
  state.approved = true;
  const cap = await host.collect(chat.collect);
  const rows = new Map();
  spaces.createRecord = async (_s, _r, _c, id, row) => {
    if (rows.has(id))
      throw Object.assign(Error(), { error: "RecordAlreadyExists" });
    rows.set(id, { cid: "test", value: row });
    throw Error("lost response");
  };
  spaces.getOwnRecord = async (_s, _r, _c, id) => rows.get(id);
  const input = { room, messageId: "m1", text: "test" };
  await assert.rejects(cap.invoke("send", input));
  assert.equal((await cap.invoke("send", input)).cid, "test");
  await assert.rejects(cap.invoke("send", { ...input, text: "different" }), {
    code: "IdempotencyConflict",
  });
  assert.equal(rows.size, 1);
  cap.close();
});

test("failed binding never unlocks pickup and a lost redeem response requires a new review", async () => {
  for (const failBind of [true, false]) {
    const { chat, host, state, pds, begin } = fixture();
    state.failBind = failBind;
    const packet = await begin();
    const signature = host.prove(packet);
    if (failBind)
      await assert.rejects(
        chat.prove(packet.id, signature),
        /Wait up to 5 minutes.*Try again/,
      );
    else await chat.prove(packet.id, signature);
    assert.equal(state.binds, 1);
    let calls = 0;
    pds.redeem = (request) => {
      calls++;
      assert.deepEqual(Object.keys(request).sort(), [
        "digest",
        "oauth",
        "verifier",
      ]);
      throw Error("synthetic sensitive transport detail");
    };
    await host.collect(async (id, verifier) => {
      await assert.rejects(
        chat.collect(id, verifier),
        failBind ? /Chat approval unavailable/ : /Start a new review/,
      );
      await assert.rejects(chat.collect(id, verifier));
    });
    assert.equal(calls, failBind ? 0 : 1);
  }
});

test("host signs one canonical enrollment for the local pair, never a Chat approval", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const receiptCertificate = senderCert();
  const receiptPin = sha(
    new X509Certificate(receiptCertificate).publicKey.export({
      type: "spki",
      format: "der",
    }),
  ).toString("base64url");
  const issuer = "https://pds.example",
    owner = "did:plc:" + "a".repeat(24),
    agent = "did:plc:" + "b".repeat(24);
  const pins = {
    publicKey,
    issuer,
    owner,
    agent,
    receiptCertificate,
    receiptPin,
  };
  const created = Math.floor(Date.now() / 1000) - 1;
  const packet = {
    domain: "agent-host-proof/v1",
    issuer,
    owner,
    agent,
    pin: [...sha(publicKey.export({ type: "spki", format: "der" }))],
    purpose: "LegacyEnrollment",
    nonce: bytes(nonce()),
    commitment: bytes(nonce()),
    created,
    expires: created + 300,
  };
  const raw = JSON.stringify(packet);
  assert.throws(() =>
    hostEnrollment(pins, generateKeyPairSync("ed25519").privateKey),
  );
  const prove = hostEnrollment(pins, privateKey);
  for (const patch of [
    { purpose: "ChatParticipant" },
    { owner: agent },
    { agent: owner },
    { issuer: "https://other.example" },
    { pin: bytes(nonce()) },
    { commitment: [] },
    { nonce: Array(32).fill(0) },
    { created: created - 400, expires: created - 100 },
    { created: created + 60, expires: created + 360 },
    { extra: true },
  ])
    assert.throws(() => prove(JSON.stringify({ ...packet, ...patch })));
  assert.throws(() => prove(raw + " "));
  assert.throws(() =>
    hostEnrollment({ ...pins, receiptPin: nonce() }, privateKey)(raw),
  );
  const sig = prove(raw);
  assert.ok(
    verify(null, Buffer.from(raw), publicKey, Buffer.from(sig, "base64url")),
  );
  assert.throws(() => prove(raw));
});
