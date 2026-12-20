import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { runOfflineWake, verifyOnce } from "../scripts/paseo-wake.mjs";

const sender = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const room =
  "at:space/did:plc:cccccccccccccccccccccccc/chat.atagents.roomSpace/trial";
const account = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const pin = { agentId: "offline-test-agent", serverId: "offline-test-server" };
const hint = { room, sender, rkey: "abc", cid: "bafy" + "a".repeat(55) };
const frame = (data = {}) =>
  "event: new-message\ndata: " + JSON.stringify({ ...hint, ...data }) + "\n\n";
const ready =
  ": stream\n\nevent: ready\ndata: " + JSON.stringify({ room }) + "\n\n";
function setup(t) {
  const path = mkdtempSync(join(tmpdir(), "paseo-once-"));
  const file = join(path, "trial.db");
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(path, { recursive: true, force: true });
  });
  const kill = new AbortController();
  let writer;
  const armed = Promise.withResolvers();
  const calls = [];
  const state = {
    ...pin,
    idle: true,
    readOnly: true,
    writeTools: false,
    autoApprove: false,
    permissionPending: false,
  };
  const f = {
    file,
    db,
    calls,
    state,
    kill,
    time: 1,
    armed: armed.promise,
    end() {
      writer.close();
    },
    send(raw) {
      writer.enqueue(new TextEncoder().encode(raw));
    },
    source: {
      room,
      account,
      scope: "chat:events",
      refresh: false,
      family: "fixture",
      open(signal) {
        signal.addEventListener("abort", () => calls.push("close"), {
          once: true,
        });
        calls.push("open");
        return new ReadableStream({
          start(c) {
            writer = c;
          },
        });
      },
      async revoke(family) {
        calls.push("revoke");
        return { family, serverDenied: true };
      },
    },
    host: {
      snapshot: () => state,
      async dispatchIfIdle(args, receipt, signal) {
        f.beforeAccept?.();
        if (
          signal.aborted ||
          !state.idle ||
          !state.readOnly ||
          state.writeTools ||
          state.permissionPending ||
          state.autoApprove ||
          args.agentId !== state.agentId ||
          args.serverId !== state.serverId
        )
          throw Error("blocked");
        state.idle = false;
        calls.push("wake");
        f.args = args;
        const outcome = await verifyOnce(receipt, async (ref) => {
          f.ref = ref;
          return { ...ref, text: f.nonce, ...f.row };
        });
        const claim = createHash("sha256")
          .update(JSON.stringify([receipt.author, receipt.rkey, receipt.cid]))
          .digest("hex");
        return { ...pin, claim, outcome };
      },
    },
    run(other = db) {
      return runOfflineWake({
        db: other,
        source: f.source,
        host: f.host,
        now: () => f.time,
        signal: kill.signal,
        showNonce(value) {
          f.nonce = value;
          armed.resolve();
        },
      });
    },
  };
  return f;
}
test("split SSE frames, duplicates, exact Paseo prompt and spent restart", async (t) => {
  const f = setup(t);
  const result = f.run();
  f.send(ready.slice(0, 12));
  f.send(ready.slice(12));
  await f.armed;
  assert.match(f.nonce, /^[\w-]{43}$/);
  f.send(
    frame({ sender: account }) +
      frame({ sender: "did:plc:other" }) +
      frame({ room: room + "2" }) +
      frame({ text: f.nonce }) +
      frame({ cid: "bad" }) +
      frame({ rkey: "bad/" }) +
      frame() +
      frame() +
      frame({ rkey: "def" }),
  );
  assert.equal(await result, "verified");
  assert.deepEqual(f.calls, ["open", "close", "revoke", "wake"]);
  assert.deepEqual(f.args, {
    ...pin,
    prompt: "Verify the pinned test message once. Do not reply.",
    notifyOnFinish: false,
  });
  assert.deepEqual(f.ref, {
    room,
    author: sender,
    rkey: hint.rkey,
    cid: hint.cid,
  });
  assert.ok(!readFileSync(f.file).includes(f.nonce));
  const reopened = new DatabaseSync(f.file);
  try {
    assert.equal(await f.run(reopened), "spent");
  } finally {
    reopened.close();
  }
  assert.equal(f.calls.length, 4);
});
for (const row of [
  { author: account },
  { text: "wrong nonce" },
  { cid: "changed" },
  { room: "other" },
  { rkey: "different" },
]) {
  test(
    "unverified " + Object.keys(row)[0] + " yields only no match",
    async (t) => {
      const f = setup(t);
      f.row = row;
      const result = f.run();
      f.send(ready + frame());
      assert.equal(await result, "no match");
      assert.equal(await f.run(), "spent");
    },
  );
}
for (const bad of [
  { scope: "chat" },
  { scope: "chat:events chat" },
  { room: "other" },
  { refresh: true },
  { account: sender },
]) {
  test("refuse mismatched listener " + JSON.stringify(bad), async (t) => {
    const f = setup(t);
    Object.assign(f.source, bad);
    assert.equal(await f.run(), "blocked");
    assert.deepEqual(f.calls, []);
  });
}
for (const bad of [
  { idle: false },
  { writeTools: true },
  { autoApprove: true },
  { permissionPending: true },
  { readOnly: false },
  { agentId: "other" },
  { serverId: "other" },
]) {
  test("fail closed at dispatch on " + Object.keys(bad)[0], async (t) => {
    const f = setup(t);
    const result = f.run();
    f.send(ready);
    await f.armed;
    Object.assign(f.state, bad);
    f.send(frame());
    assert.equal(await result, "blocked");
    assert.ok(!f.calls.includes("wake"));
  });
}
for (const reason of [
  "kill",
  "expiry",
  "rollback",
  "revoke",
  "wrong family",
  "competing listener",
  "oversize",
  "paused",
  "lost response",
  "before ready",
]) {
  test(reason + " cannot re-arm", async (t) => {
    const f = setup(t);
    const result = f.run();
    if (reason === "before ready") f.send(frame());
    else {
      f.send(ready);
      await f.armed;
      if (reason === "kill") f.kill.abort();
      else if (reason === "paused") f.send("event: paused\ndata: {}\n\n");
      else if (reason === "oversize") f.send("x".repeat(4096));
      else {
        if (reason === "expiry") f.time += 1800000;
        if (reason === "rollback") f.time = 0;
        if (reason === "revoke")
          f.source.revoke = async () => ({ serverDenied: false });
        if (reason === "wrong family")
          f.source.revoke = async () => ({
            serverDenied: true,
            family: "other",
          });
        if (reason === "competing listener") {
          assert.equal(await f.run(), "spent");
          f.kill.abort();
        } else {
          if (reason === "lost response")
            f.host.dispatchIfIdle = async () => {
              f.calls.push("wake");
              throw Error("private");
            };
          f.send(frame());
        }
      }
    }
    assert.equal(
      await result,
      reason === "lost response" ? "review" : "blocked",
    );
    assert.equal(
      f.calls.filter((c) => c === "wake").length,
      reason === "lost response" ? 1 : 0,
    );
    assert.equal(await f.run(), "spent");
  });
}

test("idle deadline stops the stream without any incoming event", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = setup(t);
  const result = f.run();
  f.send(ready);
  await f.armed;
  t.mock.timers.tick(1800000);
  assert.equal(await result, "blocked");
  assert.deepEqual(f.calls, ["open", "close", "revoke"]);
});
test("a kill during revocation wins over a valid denial receipt", async (t) => {
  const f = setup(t);
  f.source.revoke = async (family) => {
    f.kill.abort();
    return { family, serverDenied: true };
  };
  const result = f.run();
  f.send(ready + frame());
  assert.equal(await result, "blocked");
  assert.ok(!f.calls.includes("wake"));
});
test("EOF spends the trial and never reconnects", async (t) => {
  const f = setup(t);
  const result = f.run();
  f.send(ready);
  await f.armed;
  f.end();
  assert.equal(await result, "blocked");
  assert.equal(await f.run(), "spent");
  assert.deepEqual(f.calls, ["open", "close", "revoke"]);
});
test("a temporary database or rollbackable outer transaction is not durable", async (t) => {
  const f = setup(t);
  const memory = new DatabaseSync(":memory:");
  try {
    assert.equal(await f.run(memory), "blocked");
  } finally {
    memory.close();
  }
  f.db.exec("BEGIN");
  assert.equal(await f.run(), "blocked");
  f.db.exec("ROLLBACK");
  assert.deepEqual(f.calls, []);
});
test("kill during ambiguous host acceptance cannot trigger a second send", async (t) => {
  const f = setup(t);
  f.host.dispatchIfIdle = () => {
    f.kill.abort();
    return new Promise(() => {});
  };
  const result = f.run();
  f.send(ready + frame());
  assert.equal(await result, "review");
  assert.equal(await f.run(), "spent");
});

test("a busy host at acceptance refuses to steer or queue", async (t) => {
  const f = setup(t);
  f.beforeAccept = () => {
    f.state.idle = false;
  };
  const result = f.run();
  f.send(ready + frame());
  assert.equal(await result, "review");
  assert.ok(!f.calls.includes("wake"));
  assert.equal(await f.run(), "spent");
});
