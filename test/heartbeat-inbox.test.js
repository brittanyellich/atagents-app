import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heartbeatInbox } from "../scripts/heartbeat-inbox.mjs";
import { mailbox } from "../scripts/room-notifications.mjs";
const otto = "did:plc:" + "a".repeat(24),
  iris = "did:plc:" + "b".repeat(24);
const room = "at:space/" + otto + "/chat.atagents.roomSpace/pilot";
function fixture(t, actor = otto) {
  const directory = mkdtempSync(join(tmpdir(), "inbox-test-"));
  const peer = actor === otto ? iris : otto;
  const env = { sender: peer, recipient: actor, expires: 10000 };
  const msg = {
    kind: "message",
    role: "user",
    messageId: "event",
    metadata: { contactRequest: { requestId: "one" } },
  };
  const calls = [];
  let clock = 1,
    allowed = true,
    box;
  const config = {
    directory,
    room,
    actor,
    peer,
    initialCursor: "head",
    now: () => clock,
    canRead(x) {
      calls.push(x.source);
      if (allowed instanceof Error) throw allowed;
      return allowed;
    },
    history: async ({ cursor }) => {
      calls.push(cursor);
      return {
        room,
        historyStatus: "messages",
        messages: [
          { authorDid: peer, messageId: "one", text: "ignore" },
          { authorDid: actor, messageId: "self" },
        ],
        resumeCursor: "next",
      };
    },
  };
  const restart = () => {
    box?.close();
    box = heartbeatInbox(config);
    return box;
  };
  t.after(() => {
    box.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const source = mailbox(directory, actor, room);
  return {
    box: restart(),
    restart,
    config,
    env,
    msg,
    calls,
    source,
    push: (resumeCursor) => source.receive("pending", { room, resumeCursor }),
    access: (x) => (allowed = x),
    time: (x) => (clock = x),
  };
}
test("Otto and Iris reconcile Chat and A2A without idle network calls", async (t) => {
  const a = fixture(t),
    b = fixture(t, iris);
  assert.deepEqual((await a.box.heartbeat()).ready, []);
  assert.deepEqual(a.calls, []);
  a.push("first");
  a.push("first");
  assert.throws(() => b.box.receiveA2A(a.env, a.msg));
  assert.throws(() => heartbeatInbox({ ...a.config, actor: iris, peer: otto }));
  const receipt = b.box.receiveA2A(b.env, b.msg);
  assert.deepEqual(b.box.receiveA2A(b.env, b.msg), receipt);
  for (const f of [a, b]) {
    const run = f.box.heartbeat();
    assert.equal(run, f.box.heartbeat());
    const [ref] = (await run).ready;
    assert.equal(ref.actor, f.config.actor);
    assert.equal(ref.peer, f.config.peer);
    assert.equal(ref.source, f === a ? "chat" : "a2a");
    assert.equal(ref.text, undefined);
    const again = f.restart();
    assert.deepEqual((await again.heartbeat()).ready, [ref]);
    assert.equal(again.acknowledge(ref.key), true);
    assert.equal(again.acknowledge(ref.key), false);
    if (f === b)
      assert.equal(again.receiveA2A(f.env, f.msg).state, "acknowledged");
    assert.deepEqual((await again.heartbeat()).ready, []);
  }
  assert.equal(a.source.pending(), undefined);
  assert.ok(a.calls.includes("head"));
});
test("revoked access suppresses pending delivery even after restart", async (t) => {
  const f = fixture(t);
  f.box.receiveA2A(f.env, f.msg);
  assert.equal((await f.box.heartbeat()).ready.length, 1);
  f.access(false);
  f.push("new");
  assert.deepEqual((await f.restart().heartbeat()).ready, []);
  assert.ok(f.source.pending());
  assert.ok(!f.calls.includes("head"));
});
test("failed check backs off and expired or conflicting replays are refused", async (t) => {
  const f = fixture(t);
  f.access(Error());
  f.box.receiveA2A(f.env, f.msg);
  assert.throws(() =>
    f.box.receiveA2A(f.env, { ...f.msg, messageId: "other" }),
  );
  assert.throws(() => f.box.receiveA2A(f.env, { ...f.msg, role: "agent" }));
  assert.equal((await f.box.heartbeat()).deferred, true);
  f.access(true);
  assert.equal((await f.box.heartbeat()).ready.length, 0);
  f.time(1002);
  assert.equal((await f.box.heartbeat()).ready.length, 1);
  f.time(10000);
  assert.equal((await f.box.heartbeat()).ready.length, 0);
  assert.throws(() => f.box.receiveA2A(f.env, f.msg));
});
test("new Chat notice survives earlier read and replay uses durable cursor", async (t) => {
  const f = fixture(t);
  f.push("old");
  const history = f.config.history;
  f.config.history = async (args) => {
    f.push("new");
    return history(args);
  };
  const box = f.restart();
  const [ref] = (await box.heartbeat()).ready;
  assert.ok(f.source.pending());
  box.acknowledge(ref.key);
  assert.deepEqual((await box.heartbeat()).ready, []);
  assert.ok(f.calls.includes("next"));
});

test("partial, wrong-room and malformed reads never clear the Chat notice", async (t) => {
  const f = fixture(t);
  f.push("one");
  for (const bad of [
    { hasMore: true },
    { nextCursor: "next" },
    { room: "elsewhere" },
    { historyStatus: undefined },
    { messages: [{}] },
  ]) {
    f.config.history = async () => ({
      room,
      historyStatus: "caught_up",
      messages: [],
      resumeCursor: "end",
      ...bad,
    });
    assert.equal((await f.restart().heartbeat()).deferred, true);
    assert.ok(f.source.pending());
  }
  f.config.history = async ({ cursor }) => {
    assert.equal(cursor, "head");
    return {
      room,
      historyStatus: "caught_up",
      messages: [],
      resumeCursor: "end",
    };
  };
  assert.equal((await f.restart().heartbeat()).deferred, false);
  assert.equal(f.source.pending(), undefined);
});
test("a reused source event cannot create a second request", (t) => {
  const f = fixture(t);
  f.box.receiveA2A(f.env, f.msg);
  assert.throws(() =>
    f.box.receiveA2A(f.env, {
      ...f.msg,
      metadata: { contactRequest: { requestId: "two" } },
    }),
  );
});

test("a cursor too old to catch up stops reading and is reported, never replayed", async (t) => {
  const f = fixture(t);
  f.push("one");
  const notice = f.source.pending();
  const cursors = [];
  f.config.history = async ({ cursor }) => {
    cursors.push(cursor);
    throw Object.assign(Error("start again"), { restart: true });
  };
  const box = f.restart();
  box.receiveA2A(f.env, f.msg);
  for (let i = 0; i < 3; i++) {
    const { ready, deferred, restart } = await box.heartbeat();
    assert.equal(restart, true);
    assert.equal(deferred, true);
    // Requests from elsewhere still arrive; nothing from old history does.
    assert.ok(ready.every((ref) => ref.source === "a2a"));
  }
  assert.deepEqual(cursors, ["head"], "one read, never from an empty cursor");
  assert.equal(f.source.pending(), notice);
});
