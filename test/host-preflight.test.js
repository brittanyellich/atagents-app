import test from "node:test";
import assert from "node:assert/strict";
import { inspect, evaluate, detect } from "../operator/preflight.mjs";
const ack = () => "ACKNOWLEDGE MAIN MAC";
test("sudo risks never permit acknowledgement", () => {
  for (const risk of [
    "NOPASSWD: ALL",
    "Defaults:alex !authenticate",
    "timestamp_timeout = -1",
    "timestamp_timeout=5",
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
        ? { uid: 0, mode: 0o440, isDirectory: () => true, isFile: () => true }
        : undefined,
    command: (p) => (p.endsWith("find") ? "" : "PASSWD: ALL"),
  };
  inspect("alex", false, io);
  const scan = (text) => inspect("alex", false, { ...io, read: () => text });
  scan("root ALL=(ALL) ALL\n# %wheel ALL=(ALL) NOPASSWD: ALL");
  scan("  # Defaults !authenticate\r\n#includedir /private/etc/sudoers.d");
  inspect("alex", false, {
    ...io,
    entries: (p) => (p.endsWith("sudoers.d") ? ["sample"] : []),
    read: (p) =>
      p.endsWith("sample") ? "# NOPASSWD: ALL" : "root ALL=(ALL) ALL",
  });
  for (const active of [
    "#include /other",
    "#includedir /other",
    "#123 ALL=(ALL) NOPASSWD: ALL",
    "%wheel ALL=(ALL) NOPASSWD: ALL",
    "# sample \\\nDefaults !authenticate",
    "Defaults !authen\\\nticate",
  ])
    assert.throws(() => scan("root ALL=(ALL) ALL\n" + active));
  inspect("alex", false, {
    ...io,
    read: () => "@includedir /private/etc/sudoers.d",
  });
  assert.throws(() =>
    inspect("alex", false, { ...io, read: () => "@include /extra" }),
  );
  assert.throws(() => inspect("alex", true, io, ack));
  for (const change of [
    { command: (p) => (p.endsWith("find") ? "" : "NOPASSWD: ALL") },
    { command: () => "/private/etc/sudoers.d" },
    {
      stat: (p) =>
        p.endsWith("sudoers.d")
          ? { uid: 0, mode: 0o777, isDirectory: () => true }
          : io.stat(p),
    },
    {
      entries: (p) => (p.endsWith("sudoers.d") ? ["extra"] : []),
      read: (p) => (p.endsWith("extra") ? "!authenticate" : "safe"),
    },
    {
      entries: (p) => (p.endsWith("LaunchAgents") ? ["x.plist"] : []),
      stat: () => ({ uid: 0, isDirectory: () => true, isFile: () => true }),
      command: (p) =>
        p.endsWith("plutil")
          ? JSON.stringify({
              Label: "com.example",
              ProgramArguments: ["/bin/claude"],
            })
          : io.command(p),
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
