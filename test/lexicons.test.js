import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Lexicons } from "@atproto/lexicon";

const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`../lexicons/chat/atagents/${name}.json`, import.meta.url),
    ),
  );
const lex = new Lexicons([load("room"), load("message")]);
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
