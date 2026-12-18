import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { mailbox } from "../scripts/room-notifications.mjs";
import { chatWake } from "../scripts/chat-wake.mjs";

const actor = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const rooms = ["first", "second"].map(
  (k) => "at:space/" + actor + "/chat.atagents.roomSpace/" + k,
);
const hint = {
  method: "notifications/resources/updated",
  params: { uri: "atagent://notifications" },
};
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "chat-wake-"));
  const controller = new AbortController();
  const calls = [];
  const config = {
    actor,
    rooms,
    directory,
    signal: controller.signal,
    canRead: () => true,
    processRoom: async ({ room }) => {
      calls.push(room);
      return true;
    },
  };
  const boxes = rooms.map((room) => mailbox(directory, actor, room));
  function push(index, cursor) {
    boxes[index].receive("pending", {
      room: rooms[index],
      resumeCursor: cursor,
    });
  }
  return { controller, config, calls, boxes, push };
}

test("only a resource update wakes work and duplicate hints share a drain", async () => {
  const f = fixture();
  const host = chatWake(f.config);
  f.push(0, "a");
  assert.equal(
    await host.notify({ method: hint.method, params: { uri: "other" } }),
    false,
  );
  assert.deepEqual(f.calls, []);
  const p = host.notify(hint);
  assert.equal(host.notify(hint), p);
  assert.equal(await p, true);
  await host.notify(hint);
  assert.deepEqual(f.calls, [rooms[0]]);
  assert.equal(f.boxes[0].pending(), undefined);
});

test("a late completion never clears a newer notice", async () => {
  const f = fixture();
  const host = chatWake({
    ...f.config,
    processRoom: async ({ room }) => {
      f.calls.push(room);
      if (f.calls.length === 1) f.push(0, "b");
      return true;
    },
  });
  f.push(0, "a");
  assert.equal(await host.resume(), true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.boxes[0].pending(), undefined);
});

test("failed work stays pending across restart without blocking another room", async () => {
  const f = fixture();
  f.push(0, "a");
  f.push(1, "b");
  const host = chatWake({
    ...f.config,
    processRoom: async ({ room }) => {
      if (room === rooms[0]) throw Error("offline");
      return true;
    },
  });
  assert.equal(await host.notify(hint), false);
  assert.ok(f.boxes[0].pending());
  assert.equal(f.boxes[1].pending(), undefined);
  assert.equal(await chatWake(f.config).resume(), true);
  assert.deepEqual(f.calls, [rooms[0]]);
});

test("access loss, account isolation and interrupted work", async () => {
  const f = fixture();
  f.push(0, "a");
  await chatWake({
    ...f.config,
    actor: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  }).resume();
  assert.equal(
    await chatWake({ ...f.config, canRead: () => false }).resume(),
    false,
  );
  assert.deepEqual(f.calls, []);
  const host = chatWake({
    ...f.config,
    processRoom: async () => {
      f.controller.abort();
      return true;
    },
  });
  assert.equal(await host.resume(), false);
  assert.ok(f.boxes[0].pending());
});
