import test from "node:test";
import assert from "node:assert/strict";
import { checkOwner, parseHost, checkTerminal } from "../operator/owner.mjs";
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
    checkOwner(
      dir,
      file,
      "samplehost:9012\n",
      "samplehost",
      "9012",
      "samplehost",
    ),
  );
});

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
test("root helper rejects ACLs and failed inspection before loading host code", () => {
  const src = readFileSync("operator/approve.sh", "utf8");
  const gate = src.slice(
    src.indexOf("check_pin_tree()"),
    src.indexOf("for file in"),
  );
  assert.match(gate, /"\$root" "\$pin" "\$binding" -prune .* -acl/);
  assert.ok(
    src.indexOf("check_pin_tree || exit 1") < src.indexOf('cd "$root"'),
  );
  for (const [entry, rc, ok] of [
    ["", 0, true],
    ["", 1, false],
    ["/Library", 0, false],
    ["/Library/AgentOperator", 0, false],
    ["/Library/AgentOperator/owner", 0, false],
    ["/Library/AgentOperator/host", 0, false],
    ["/Library/AgentOperator/release/nested", 0, false],
  ]) {
    const cmd =
      'pin=/Library/AgentOperator/owner; inspect(){ if [ "$entry" = /Library/AgentOperator/release/nested ] && [ "$1" = /Library ]; then return 0; fi; echo "$entry"; return "$rc"; }\n' +
      gate.replaceAll("/usr/bin/find", "inspect");
    assert.equal(
      spawnSync("/bin/sh", ["-c", cmd], { env: { entry, rc: String(rc) } })
        .status === 0,
      ok,
    );
  }
});

test("require an explicit exact host binding", () => {
  assert.equal(parseHost("samplehost\n"), "samplehost");
  for (const raw of [
    "",
    "samplehost",
    "../samplehost\n",
    "samplehost\notherhost\n",
    "other\n",
  ])
    assert.throws(() => parseHost(raw));
});

test("caller-provided identity cannot substitute a service-owned terminal", () => {
  const owner = 10001,
    service = 10002;
  const tty = { isCharacterDevice: () => true, uid: owner, rdev: 7 };
  checkTerminal([tty, tty, tty], owner, service);
  for (const diff of [
    { uid: service },
    { uid: 0 },
    { rdev: 8 },
    { isCharacterDevice: () => false },
  ]) {
    assert.throws(() =>
      checkTerminal([tty, { ...tty, ...diff }, tty], owner, service),
    );
  }
  assert.throws(() => checkTerminal([tty, tty, tty], owner, owner));
});
