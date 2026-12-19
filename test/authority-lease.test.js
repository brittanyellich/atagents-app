import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { nonce } from "../src/store.js";
import { participant } from "../src/authority-lease.js";

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1700000000000 });
  const rp = generateKeyPairSync("ed25519"),
    requests = [],
    calls = [];
  const allow = (body) =>
    sign(null, Buffer.from(body), rp.privateKey).toString("base64url");
  const options = {
    binding: nonce(),
    digest: nonce(),
    session: nonce(),
    epoch: nonce(),
    pins: {
      publicKey: generateKeyPairSync("ed25519").publicKey,
      receiptPin: nonce(),
      rpKey: rp.publicKey,
    },
    authority: {
      attest(body) {
        requests.push(body);
        return allow(body);
      },
    },
    dispatch: (call) => {
      calls.push(call);
      return "ok";
    },
  };
  return {
    options,
    allow,
    requests,
    calls,
    tick: (ms) => t.mock.timers.tick(ms),
  };
}
test("renewal is demand driven, serialized and bounded even during RP outage", async (t) => {
  const { options, requests, calls, tick } = fixture(t);
  const cap = await participant(options);
  await cap.invoke("start");
  tick(59000);
  await cap.invoke("send");
  assert.equal(requests.length, 1);
  tick(1000);
  assert.ok(calls[0].signal.aborted);
  assert.throws(calls[0].check);
  assert.equal(requests.length, 1);
  await Promise.all(["list_rooms", "history"].map((x) => cap.invoke(x)));
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0], requests[1]);
  assert.ok(!requests[0].includes(options.session));
  cap.close();
  assert.ok(calls.at(-1).signal.aborted);
  await assert.rejects(cap.invoke("history"));
});
test("unreachable RP or replay cannot extend the window", async (t) => {
  const { options, allow, tick, calls } = fixture(t);
  for (const outage of [true, false]) {
    let saved;
    options.authority.attest = (body) => {
      if (!saved) return (saved = allow(body));
      if (outage) throw Error("offline");
      return saved;
    };
    const cap = await participant(options);
    tick(60000);
    await assert.rejects(cap.invoke("send"));
    await assert.rejects(cap.invoke("list_rooms"));
  }
  assert.equal(calls.length, 0);
});
test("signature must cover every field including approval epoch and challenge", async (t) => {
  const { options, allow } = fixture(t);
  for (let i = 0; i < 6; i++) {
    options.authority.attest = (body) => {
      const fields = JSON.parse(body);
      fields[i] = nonce();
      return allow(JSON.stringify(fields));
    };
    await assert.rejects(participant(options));
  }
  options.authority.attest = allow;
  const original = options.pins.rpKey;
  options.pins.rpKey = generateKeyPairSync("ed25519").publicKey;
  await assert.rejects(participant(options));
  options.pins.publicKey = options.pins.rpKey = original;
  options.authority.attest = allow;
  await assert.rejects(participant(options));
});
test("delayed proof cannot restart the clock or release a late result", async (t) => {
  const { options, allow, tick } = fixture(t);
  options.authority.attest = (body) => {
    tick(2000);
    return allow(body);
  };
  options.dispatch = () => {
    tick(58000);
    return "late";
  };
  const cap = await participant(options);
  for (const action of ["create", "join", "admin", "refresh", "invite"])
    await assert.rejects(cap.invoke(action));
  await assert.rejects(cap.invoke("history"));
  cap.close();
});
