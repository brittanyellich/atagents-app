import { execFileSync } from "node:child_process";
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

test("preflight is importable from node -e without a script path", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    'import { inspect } from "./operator/preflight.mjs"; if (typeof inspect !== "function") process.exit(1)',
  ]);
});

test(
  "pilot ACK waits on a terminal with nonblocking stdin and fails closed",
  {
    skip: process.platform === "win32",
  },
  () => {
    const probe = `
    import { evaluate, readAcknowledgement } from "./operator/preflight.mjs";
    import { isatty } from "node:tty";
    if (!isatty(0) || !isatty(2)) process.exit(2);
    try {
      evaluate(["safe"], ["tool"], true, readAcknowledgement);
    } catch { process.exit(1); }
  `;
    execFileSync(
      "python3",
      [
        "-c",
        String.raw`
import os, pty, select, sys, time
for reply, expected in [(b"ACKNOWLEDGE MAIN MAC\n", 0), (b"no\n", 1),
                        (b"ACKNOWLEDGE MAIN MAC" + b" " * 64 + b"\n", 1)]:
    pid, fd = pty.fork()
    if pid == 0:
        os.set_blocking(0, False)
        os.execl(sys.argv[1], sys.argv[1], "--input-type=module", "-e", sys.argv[2])
    try:
        data = b""
        while b"to continue." not in data:
            if not select.select([fd], [], [], 3)[0]:
                raise RuntimeError("no ACK prompt")
            chunk = os.read(fd, 1024)
            if not chunk:
                raise RuntimeError("closed before prompt")
            data += chunk
        time.sleep(0.1)
        if os.waitpid(pid, os.WNOHANG)[0]:
            raise RuntimeError("did not wait for input")
        os.write(fd, reply)
        # Drain terminal echo so the child can close the slave on macOS.
        os.read(fd, 1024)
        if os.waitpid(pid, 0)[1] != expected << 8:
            raise RuntimeError("unexpected ACK result")
    finally:
        os.close(fd)
`,
        process.execPath,
        probe,
      ],
      { timeout: 15000 },
    );
  },
);

test("ACK retries only temporary unavailability and closes on exhaustion", () => {
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { readAcknowledgement } from "./operator/preflight.mjs";
    let tries = 0, closed = 0, code = "EAGAIN", succeed = true;
    fs.openSync = () => 42;
    fs.closeSync = fd => { assert.equal(fd, 42); closed++; };
    fs.readSync = (fd, buf) => {
      assert.equal(fd, 42);
      if (++tries === 2 && succeed) return buf.write("ACKNOWLEDGE MAIN MAC\\n");
      throw Object.assign(new Error("read failed"), {code});
    };
    syncBuiltinESMExports();
    Atomics.wait = () => {};
    assert.equal(readAcknowledgement(), "ACKNOWLEDGE MAIN MAC");
    succeed = false;
    tries = 0;
    assert.throws(readAcknowledgement, {code: "EAGAIN"});
    assert.equal(tries, 101);
    tries = 0;
    code = "EIO";
    assert.throws(readAcknowledgement, {code: "EIO"});
    assert.equal(tries, 1);
    assert.equal(closed, 3);
  `,
    ],
    { timeout: 5000, stdio: "pipe" },
  );
});
