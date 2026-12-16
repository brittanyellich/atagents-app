// M2 acceptance: rooms on Spaces against a disposable vlPDS.
// Usage: ATAGENTS_PDS=http://127.0.0.1:<port> npm run test:kit
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { account, world, PDS } from "./pds.mjs";

const skip = !PDS && "set ATAGENTS_PDS to a vlPDS from test/kit/pds/build.sh";
let w, alice, bob, eve, room, otherRoom;

before(async () => {
  if (skip) return;
  w = world();
  [alice, bob, eve] = await Promise.all(
    ["alice", "bob", "eve"].map((name) => account(name)),
  );
  await w.grant(alice, "owner");
  for (const who of [alice, bob, eve]) await w.grant(who, "participant");
  ({ room } = await w.rooms.create(alice.did, { name: "Planning" }));
  ({ room: otherRoom } = await w.rooms.create(alice.did, { name: "Other" }));
  const owner = await w.atproto.restore("owner", alice.did);
  await w.spaces.putMembers(owner, room, [
    { did: bob.did, read: true, write: true },
  ]);
});

test(
  "the owner creates a room: a Space plus its room record",
  { skip },
  async () => {
    assert.match(
      room,
      /^at:space\/did:plc:[a-z0-9]+\/chat\.atagents\.roomSpace\//,
    );
    const opened = await w.rooms.open(alice.did, room);
    assert.equal(opened.name, "Planning");
    assert.equal(opened.authority, alice.did);
    assert.ok((await w.rooms.list(alice.did)).includes(room));
  },
);

test("two humans exchange messages, merged in order", { skip }, async () => {
  const start = await w.rooms.history(bob.did, room, { cursor: "" });
  assert.equal(start.historyStatus, "empty_room");
  await w.rooms.send(alice.did, room, { messageId: "a1", text: "hello bob" });
  await w.rooms.send(bob.did, room, { messageId: "b1", text: "hi alice" });
  await w.rooms.send(alice.did, room, { messageId: "a2", text: "lunch?" });

  const full = await w.rooms.history(bob.did, room);
  assert.deepEqual(
    full.messages.map((m) => [m.authorDid, m.messageId, m.text]),
    [
      [alice.did, "a1", "hello bob"],
      [bob.did, "b1", "hi alice"],
      [alice.did, "a2", "lunch?"],
    ],
  );

  const since = await w.rooms.history(alice.did, room, {
    cursor: start.resumeCursor,
  });
  assert.deepEqual(
    since.messages.map((m) => m.messageId),
    ["a1", "b1", "a2"],
  );
  const after = await w.rooms.history(alice.did, room, {
    cursor: since.resumeCursor,
  });
  assert.equal(after.historyStatus, "caught_up");
  await w.rooms.send(bob.did, room, { messageId: "b2", text: "yes" });
  const more = await w.rooms.history(alice.did, room, {
    cursor: after.resumeCursor,
  });
  assert.deepEqual(
    more.messages.map((m) => m.messageId),
    ["b2"],
  );
  assert.ok((await w.rooms.list(bob.did)).includes(room));
});

test("sends are idempotent by message ID", { skip }, async () => {
  const first = await w.rooms.send(bob.did, room, {
    messageId: "retry1",
    text: "once",
  });
  const again = await w.rooms.send(bob.did, room, {
    messageId: "retry1",
    text: "once",
  });
  assert.equal(again.cid, first.cid);
  await assert.rejects(
    w.rooms.send(bob.did, room, { messageId: "retry1", text: "changed" }),
    { code: "IdempotencyConflict" },
  );
});

test("page cursors walk every message once", { skip }, async () => {
  for (let i = 0; i < 20; i++)
    await w.rooms.send(alice.did, room, { messageId: "p" + i, text: "p" + i });
  const seen = [];
  let pageCursor = "";
  do {
    const page = await w.rooms.history(bob.did, room, { pageCursor });
    seen.push(...page.messages.map((m) => m.authorDid + "/" + m.messageId));
    pageCursor = page.nextCursor;
  } while (pageCursor);
  const full = await w.rooms.history(bob.did, room);
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual(
    seen.sort(),
    full.messages.map((m) => m.authorDid + "/" + m.messageId).sort(),
  );
});

test("an outsider can't read or post", { skip }, async () => {
  await assert.rejects(w.rooms.history(eve.did, room), { code: "NotMember" });
  await assert.rejects(w.rooms.open(eve.did, room), { code: "NotMember" });
  await assert.rejects(
    w.rooms.send(eve.did, room, { messageId: "e1", text: "let me in" }),
    { code: "NotMember" },
  );
  const full = await w.rooms.history(bob.did, room);
  assert.ok(full.messages.every((m) => m.authorDid !== eve.did));
});

test("a member of one room is denied another room", { skip }, async () => {
  await assert.rejects(w.rooms.history(bob.did, otherRoom), {
    code: "NotMember",
  });
  await assert.rejects(
    w.rooms.send(bob.did, otherRoom, { messageId: "x1", text: "hi" }),
    { code: "NotMember" },
  );
});
