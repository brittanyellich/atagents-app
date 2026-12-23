import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inboxHost } from "../scripts/inbox-host.mjs";
const actor = "did:plc:" + "a".repeat(24),
  peer = "did:plc:" + "b".repeat(24);
const room = "at:space/" + actor + "/chat.atagents.roomSpace/pilot";
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "host-"));
  const calls = [],
    records = new Map();
  const config = {
    actor,
    peer,
    directory,
    room,
    initialCursor: "initial",
    getSession() {
      return {
        did: actor,
        async call(name, { cursor }) {
          calls.push([name, cursor]);
          if (name === "start") return { room };
          return {
            room,
            historyStatus: "messages",
            resumeCursor: "second",
            messages: [
              { authorDid: peer, messageId: "msg1", text: "do not forward" },
            ],
          };
        },
      };
    },
    authorize: () => true,
    record(ref) {
      records.set(ref.key, ref);
      return true;
    },
  };
  let host;
  function restart() {
    host?.close();
    host = inboxHost(config);
    return host;
  }
  t.after(() => {
    host.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { config, calls, records, restart, host: restart() };
}
test("no idle requests, one drain, wrong session leaves the exact notice pending", async (t) => {
  const f = fixture(t);
  const session = f.config.getSession;
  f.config.getSession = () => ({ did: peer, call: () => assert.fail() });
  const host = f.restart();
  assert.deepEqual(await host.run(), { recorded: 0, deferred: false });
  assert.equal(host.box.cursor(), "initial");
  host.box.receive("pending", { room, resumeCursor: "live" });
  const id = host.box.pending();
  const run = host.run();
  assert.equal(run, host.run());
  assert.equal((await run).deferred, true);
  assert.equal(host.box.pending(), id);
  f.config.getSession = session;
  const next = f.restart();
  assert.equal(next.box.cursor(), "live");
  assert.equal((await next.run()).recorded, 1);
  assert.deepEqual(f.calls, [
    ["history", "initial"],
    ["start", undefined],
  ]);
  assert.equal(f.records.get("chat:msg1").text, undefined);
  await next.run();
  assert.equal(f.calls.length, 2);
});
test("unconfirmed durable receipt replays idempotently and checks access again", async (t) => {
  const f = fixture(t);
  const save = f.config.record;
  f.config.record = (ref) => {
    save(ref);
    throw Error("lost receipt");
  };
  const host = f.restart();
  host.box.receive("pending", { room, resumeCursor: "hint" });
  assert.deepEqual(await host.run(), { recorded: 0, deferred: true });
  f.config.record = save;
  const session = f.config.getSession;
  f.config.getSession = () => ({
    did: actor,
    call: () => ({ code: "conversation_unavailable" }),
  });
  assert.deepEqual(await f.restart().run(), { recorded: 0, deferred: true });
  f.config.getSession = session;
  assert.equal((await f.restart().run()).recorded, 1);
  assert.equal(f.records.size, 1);
  assert.equal((await f.restart().run()).recorded, 0);
});
test("contact receipt passes only metadata and does not touch Chat", async (t) => {
  const f = fixture(t);
  f.host.receiveA2A(
    { sender: peer, recipient: actor, expires: Date.now() + 60000 },
    {
      kind: "message",
      role: "user",
      messageId: "evt",
      metadata: { contactRequest: { requestId: "one" } },
    },
  );
  assert.equal((await f.host.run()).recorded, 1);
  assert.deepEqual(f.calls, []);
  assert.equal(f.records.get("a2a:one").event, "evt");
});

test("revoking policy during session lookup prevents opening and recording", async (t) => {
  const f = fixture(t);
  let allowed = true,
    lookups = 0;
  const session = f.config.getSession;
  f.config.getSession = () => {
    if (++lookups === 2) allowed = false;
    return session();
  };
  f.config.authorize = () => allowed;
  const host = f.restart();
  host.box.receive("pending", { room, resumeCursor: "new" });
  assert.deepEqual(await host.run(), { recorded: 0, deferred: true });
  assert.deepEqual(f.calls, [["history", "initial"]]);
  assert.equal(f.records.size, 0);
});

test("the host reports that history must start again and records nothing", async (t) => {
  const f = fixture(t);
  let reads = 0;
  f.config.getSession = () => ({
    did: actor,
    async call() {
      reads++;
      return { code: "history_restart_required", hint: "x" };
    },
  });
  const host = f.restart();
  host.box.receive("pending", { room, resumeCursor: "live" });
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await host.run(), {
      recorded: 0,
      deferred: true,
      restart: true,
    });
  assert.equal(reads, 1);
  assert.equal(f.records.size, 0);
});
