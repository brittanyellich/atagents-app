import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Lexicons } from "@atproto/lexicon";
import { reactionRecord } from "../src/reaction-record.js";
import { MESSAGE, REACTION, ROOM, SPACE_TYPE } from "../src/scopes.js";

const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`../lexicons/chat/atagents/${name}.json`, import.meta.url),
    ),
  );
const lex = new Lexicons([load("room"), load("message"), load("reaction")]);
const now = new Date().toISOString();

test("room record validates", () => {
  lex.assertValidRecord("chat.atagents.room", {
    $type: "chat.atagents.room",
    name: "Agents",
    createdAt: now,
  });
  assert.throws(() =>
    lex.assertValidRecord("chat.atagents.room", {
      $type: "chat.atagents.room",
      createdAt: now,
    }),
  );
});

test("message record validates", () => {
  lex.assertValidRecord("chat.atagents.message", {
    $type: "chat.atagents.message",
    text: "hello **room**",
    createdAt: now,
  });
  for (const text of ["", "x".repeat(4097)]) {
    assert.throws(() =>
      lex.assertValidRecord("chat.atagents.message", {
        $type: "chat.atagents.message",
        text,
        createdAt: now,
      }),
    );
  }
});

test("a reaction as we write it validates; others don't", () => {
  const { record } = reactionRecord(
    "at:space/did:plc:" + "a".repeat(24) + "/" + SPACE_TYPE + "/launch",
    {
      author: "did:plc:" + "b".repeat(24),
      messageId: "m1",
      cid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
      emoji: "👩🏽‍🚀",
    },
  );
  const valid = (value) => lex.assertValidRecord(REACTION, value);
  valid(record);
  const { uri, cid } = record.subject;
  for (const wrong of [
    { emoji: "👍👍" },
    { emoji: "" },
    { subject: { uri } },
    { subject: { uri: "m1", cid } },
    { subject: { uri, cid: "x" } },
    { createdAt: undefined },
  ])
    assert.throws(() => valid({ ...record, ...wrong }), JSON.stringify(wrong));
});

// Issuers resolve a space type's declaration and refuse a grant they can't
// read (bsky.social: "Unable to retrieve space declarations"). One schema has
// one main type, so the Space type needs its own NSID, distinct from the room
// record. Mirrors the checks in vlpds handle-dns lexicon::space_declaration.
test("roomSpace is a valid Space declaration, distinct from its records", () => {
  const space = load("roomSpace");
  assert.equal(space.lexicon, 1);
  assert.equal(space.id, SPACE_TYPE);
  const { main, ...rest } = space.defs;
  assert.deepEqual(rest, {});
  assert.equal(main.type, "space");
  // Older issuers use name, newer issuers read title (proposal 118).
  assert.equal(main.title, main.name);
  assert.ok(main.name.length >= 1 && main.name.length <= 64);
  assert.ok(["tid", "nsid", "any", "record-key"].includes(main.key));
  assert.deepEqual(main.collections, [ROOM, MESSAGE, REACTION]);
  for (const nsid of main.collections) {
    assert.notEqual(nsid, SPACE_TYPE);
    assert.equal(lex.getDef(nsid).type, "record");
  }
});
