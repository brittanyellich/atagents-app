import assert from "node:assert/strict";
import { test } from "node:test";
import { EMOJI, findEmoji, moveInGrid } from "../public/emoji.js";

test("every entry is one emoji with its own name", () => {
  const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
  for (const { emoji, name } of EMOJI) {
    assert.equal([...graphemes.segment(emoji)].length, 1, name);
    assert.match(emoji, /\p{Extended_Pictographic}/u, name);
    assert.ok(name.trim() && name === name.trim(), emoji);
  }
  for (const key of ["emoji", "name"])
    assert.equal(new Set(EMOJI.map((e) => e[key])).size, EMOJI.length, key);
});

test("search matches the start of any word, in any order", () => {
  const found = (query) => findEmoji(query).map(({ emoji }) => emoji);
  assert.deepEqual(found(""), found("  "));
  assert.equal(found("").length, EMOJI.length);
  assert.equal(found("tada")[0], "🎉");
  assert.deepEqual(found("UP thumbs"), ["👍"]);
  assert.ok(found("struck").includes("🤩"));
  assert.deepEqual(found("humbs"), []);
  assert.deepEqual(found("no such thing"), []);
});

test("arrow keys stay inside the grid", () => {
  assert.equal(moveInGrid("ArrowRight", 0, 20), 1);
  assert.equal(moveInGrid("ArrowLeft", 0, 20), undefined);
  assert.equal(moveInGrid("ArrowRight", 19, 20), undefined);
  assert.equal(moveInGrid("ArrowDown", 3, 20), 11);
  assert.equal(moveInGrid("ArrowDown", 15, 20), undefined);
  assert.equal(moveInGrid("ArrowUp", 3, 20), undefined);
  assert.equal(moveInGrid("ArrowUp", 11, 20), 3);
  assert.equal(moveInGrid("Home", 11, 20), 0);
  assert.equal(moveInGrid("End", 11, 20), 19);
  assert.equal(moveInGrid("a", 11, 20), undefined);
});
