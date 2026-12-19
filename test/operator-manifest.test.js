import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  chmodSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("manifest binds commit, executable and exact tree, rejecting links", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sealed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = (sha = "a".repeat(40)) =>
    execFileSync("/usr/bin/perl", ["operator/manifest.pl", sha, root], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  mkdirSync(root + "/release");
  writeFileSync(root + "/node", "abc");
  writeFileSync(root + "/release/test file", "abc");
  chmodSync(root + "/node", 0o755);
  const before = manifest();
  chmodSync(root + "/node", 0o644);
  assert.notEqual(manifest(), before);
  chmodSync(root + "/node", 0o755);
  assert.match(
    before,
    /ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  \.\/node/,
  );
  assert.equal(manifest(), before);
  assert.notEqual(manifest("b".repeat(40)), before);
  assert.throws(() => manifest("main"));
  writeFileSync(root + "/release/test file", "changed");
  assert.notEqual(manifest(), before);
  writeFileSync(root + "/release/test file", "abc");
  mkdirSync(root + "/release/extra");
  assert.notEqual(manifest(), before);
  symlinkSync("node", root + "/alias");
  assert.throws(() => manifest());
  rmSync(root + "/alias");
  linkSync(root + "/node", root + "/alias");
  assert.throws(() => manifest());
});
