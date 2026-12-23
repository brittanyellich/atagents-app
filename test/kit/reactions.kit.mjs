// Reactions against a disposable vlPDS: real consent, records and change feed.
// Usage: ATAGENTS_PDS=http://127.0.0.1:<port> npm run test:kit
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { MESSAGE, REACTION, REACTIONS } from "../../src/scopes.js";
import { account, world, PDS } from "./pds.mjs";

const skip = !PDS && "set ATAGENTS_PDS to a vlPDS from test/kit/pds/build.sh";
let w, alice, bob, eve, room, start;

const react = (who, on = true, emoji = "👍") =>
  w.reactions.set(who.did, room, {
    author: alice.did,
    messageId: "a1",
    emoji,
    on,
  });
const since = (cursor) =>
  w.rooms.history(alice.did, room, { cursor, reactions: true });

before(async () => {
  if (skip) return;
  w = world();
  [alice, bob, eve] = await Promise.all(
    ["alice", "bob", "eve"].map((name) => account(name)),
  );
  await w.grant(alice, "owner");
  for (const who of [alice, bob, eve]) await w.grant(who, "participant");
  ({ room } = await w.rooms.create(alice.did, { name: "Reactions" }));
  const owner = await w.atproto.restore("owner", alice.did);
  await w.spaces.putMembers(owner, room, [
    { did: bob.did, read: true, write: true },
  ]);
  await w.rooms.send(alice.did, room, { messageId: "a1", text: "hello" });
  await w.rooms.send(bob.did, room, { messageId: "b1", text: "hi" });
  ({ resumeCursor: start } = await since(""));
});

test(
  "reacting needs its own consent, for reactions only",
  { skip },
  async () => {
    await assert.rejects(react(bob), { code: "ReactionGrantRequired" });
    for (const who of [bob, eve])
      assert.equal((await w.grant(who, "reactions")).scope, REACTIONS);
  },
);

test(
  "a reaction is written once and reaches the change feed",
  { skip },
  async () => {
    const added = await react(bob);
    assert.equal((await react(bob)).key, added.key);
    const { reactions, complete } = await w.reactions.list(alice.did, room);
    assert.deepEqual([reactions.length, complete], [1, true]);
    const now = await since(start);
    assert.deepEqual(now.messages, []);
    assert.deepEqual(
      now.reactions.map((r) => [r.by, r.messageId, r.emoji]),
      [[bob.did, "a1", "👍"]],
    );
    const plain = await w.rooms.history(alice.did, room, { cursor: start });
    assert.deepEqual([plain.messages, plain.reactions], [[], undefined]);
  },
);

test("taking it back is a removal in the change feed", { skip }, async () => {
  const { resumeCursor: added } = await since(start);
  const { key } = await react(bob, false);
  assert.equal((await react(bob, false)).removed, true, "twice is fine");
  assert.deepEqual((await w.reactions.list(alice.did, room)).reactions, []);
  // From before it was added, and from after.
  for (const cursor of [start, added]) {
    const { messages, reactions } = await since(cursor);
    assert.deepEqual(messages, []);
    assert.deepEqual(reactions, [{ by: bob.did, key, removed: true }]);
  }
  await react(bob);
  const [again] = (await since(added)).reactions;
  assert.deepEqual([again.key, again.removed], [key, undefined]);
});

test("neither grant can do the other's work", { skip }, async () => {
  const [chat, reacting] = await Promise.all(
    ["participant", "reactions"].map((p) => w.atproto.restore(p, bob.did)),
  );
  const { spaces } = w;
  for (const attempt of [
    () => spaces.createRecord(chat, room, REACTION, "x", { $type: REACTION }),
    () => spaces.deleteRecord(chat, room, REACTION, "x"),
    () => spaces.createRecord(reacting, room, MESSAGE, "x", { $type: MESSAGE }),
    () => spaces.deleteRecord(reacting, room, MESSAGE, "b1"),
  ])
    await assert.rejects(attempt, { status: 403, error: "ScopeMissingError" });
});

test(
  "an outsider with the reaction grant is still refused",
  { skip },
  async () => {
    await assert.rejects(react(eve), { code: "NotMember" });
    await assert.rejects(w.reactions.list(eve.did, room), {
      code: "NotMember",
    });
  },
);

test("the reaction session refreshes and keeps working", { skip }, async () => {
  const session = await w.atproto.restore("reactions", bob.did);
  await session.getTokenInfo(true);
  await react(bob, true, "🎉");
  const { reactions } = await w.reactions.list(bob.did, room);
  assert.deepEqual(reactions.map((r) => r.emoji).sort(), ["🎉", "👍"].sort());
});
