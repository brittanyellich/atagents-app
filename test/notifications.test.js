import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { listen, mailbox } from "../scripts/room-notifications.mjs";
test("a late acknowledgement or reconnect cannot erase a newer hint", () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-inbox-"));
  const box = mailbox(dir, "actor", "room");
  const event = (cursor) => ({ room: "room", resumeCursor: cursor });
  box.receive("ready", event("a"));
  box.receive("pending", event("b"));
  const first = box.pending();
  box.receive("pending", event("c"));
  const next = box.pending();
  assert.notEqual(first, next);
  assert.equal(box.acknowledge(first), false);
  box.receive("ready", event("d"));
  assert.equal(box.pending(), next);
  assert.equal(mailbox(dir, "other", "room").pending(), undefined);
  assert.equal(mailbox(dir, "actor", "other").pending(), undefined);
  assert.equal(box.acknowledge(next), true);
  assert.equal(box.pending(), undefined);
  assert.equal(box.cursor(), "d");
});

test("the listener stops, and doesn't reconnect, when its cursor is too old", async (t) => {
  const box = mailbox(mkdtempSync(join(tmpdir(), "chat-inbox-")), "a", "room");
  box.receive("ready", { room: "room", resumeCursor: "old" });
  const cursors = [];
  t.mock.method(globalThis, "fetch", async (_url, { headers }) => {
    cursors.push(headers["last-event-id"]);
    return new Response(
      'event: paused\ndata: {"room":"room","code":"StartAgain"}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  await assert.rejects(
    listen({ room: "room", box, getToken: async () => "token" }),
    /Chat stream paused: StartAgain/,
  );
  assert.deepEqual(cursors, ["old"]);
  assert.equal(box.cursor(), "old");
  assert.equal(box.pending(), undefined);
});
