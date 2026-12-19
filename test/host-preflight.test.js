import test from "node:test";
import assert from "node:assert/strict";
import { inspect, evaluate, detect } from "../operator/preflight.mjs";
const ack = () => "ACKNOWLEDGE MAIN MAC";
test("sudo risks never permit acknowledgement", () => {
  for (const risk of [
    "NOPASSWD: ALL",
    "Defaults:alex !authenticate",
    "timestamp_timeout = -1",
    "Defaults !tty_tickets",
    "timestamp_type=global",
    "",
  ])
    assert.throws(() => evaluate([risk], [], true, ack));
});
test("dedicated tools fail, pilot requires acknowledgement", () => {
  for (const name of [
    "Paseo.app",
    "Claude",
    "OpenCode",
    "Cursor",
    "op",
    "com.openai.codex.agent",
    ".codex",
  ])
    assert.ok(detect(name));
  for (const [pilot, reply] of [
    [false, ack],
    [true, () => "yes"],
  ])
    assert.throws(() => evaluate(["safe"], ["op"], pilot, reply));
  evaluate(["safe"], ["op"], true, ack);
});
test("include files, effective policy, labels, Homebrew and lookup errors", () => {
  const io = {
    entries: () => [],
    read: () => "root ALL=(ALL) ALL",
    stat: (p) =>
      p.includes("sudoers")
        ? { uid: 0, mode: 0o440, isFile: () => true }
        : undefined,
    command: () => "PASSWD: ALL",
  };
  inspect("alex", false, io);
  for (const change of [
    { command: () => "NOPASSWD: ALL" },
    {
      entries: (p) => (p.endsWith("sudoers.d") ? ["extra"] : []),
      read: (p) => (p.endsWith("extra") ? "!authenticate" : "safe"),
    },
    {
      entries: (p) => (p.endsWith("LaunchAgents") ? ["x.plist"] : []),
      stat: () => ({ uid: 0, isFile: () => true }),
      command: (p) => (p.endsWith("plutil") ? "ai.paseo" : "safe"),
    },
    {
      stat: (p) =>
        p === "/opt/homebrew"
          ? { uid: 501, isDirectory: () => true }
          : io.stat(p),
    },
    {
      entries: () => {
        throw Error();
      },
    },
  ])
    assert.throws(() => inspect("alex", false, { ...io, ...change }));
});
