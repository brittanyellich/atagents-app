import test from "node:test";
import assert from "node:assert/strict";
import { checkOwner } from "../operator/owner.mjs";
const dir = { uid: 0, mode: 0o755, isDirectory: () => true };
const file = { uid: 0, mode: 0o644, nlink: 1, isFile: () => true };
test("owner pins require both original sudo identities for each coworker", () => {
  for (const [name, uid] of [
    ["alex", "501"],
    ["sam", "523"],
  ]) {
    const pin = name + ":" + uid + "\n";
    checkOwner(dir, file, pin, name, uid);
    for (const pair of [
      [name, "600"],
      ["other", uid],
      [name, undefined],
      [undefined, uid],
    ])
      assert.throws(() => checkOwner(dir, file, pin, ...pair));
    for (const other of [pin + pin, pin.trim(), pin + " "])
      assert.throws(() => checkOwner(dir, file, other, name, uid));
  }
});
test("reject writable or substituted pins and service account", () => {
  const args = ["alex:501\n", "alex", "501"];
  for (const diff of [
    { uid: 501 },
    { mode: 0o775 },
    { isDirectory: () => false },
  ])
    assert.throws(() => checkOwner({ ...dir, ...diff }, file, ...args));
  for (const diff of [
    { uid: 501 },
    { mode: 0o666 },
    { nlink: 2 },
    { isFile: () => false },
  ])
    assert.throws(() => checkOwner(dir, { ...file, ...diff }, ...args));
  assert.throws(() =>
    checkOwner(dir, file, "irishost:502\n", "irishost", "502"),
  );
});

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
test("root helper rejects ACLs and failed inspection before loading host code", () => {
  const src = readFileSync("operator/approve.sh", "utf8");
  const gate = src.slice(
    src.indexOf("check_pin_tree()"),
    src.indexOf('[ -f "$pin" ]'),
  );
  assert.match(gate, /IrisHost "\$pin" -prune .* -acl/);
  assert.ok(src.indexOf("check_pin_tree || exit 1") < src.indexOf("cd /Users"));
  for (const [entry, rc, ok] of [
    ["", 0, true],
    ["", 1, false],
    ["/Library", 0, false],
    ["/Library/IrisHost", 0, false],
    ["/Library/IrisHost/owner", 0, false],
  ]) {
    const cmd =
      'pin=/Library/IrisHost/owner; inspect(){ echo "$entry"; return "$rc"; }\n' +
      gate.replace("/usr/bin/find", "inspect");
    assert.equal(
      spawnSync("/bin/sh", ["-c", cmd], { env: { entry, rc: String(rc) } })
        .status === 0,
      ok,
    );
  }
});
