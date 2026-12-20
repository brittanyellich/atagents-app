import { execFileSync } from "node:child_process";
import {
  closeSync,
  openSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";

const unsafe =
  /NOPASSWD|!\s*(?:authenticate|tty_tickets)\b|timestamp_timeout\s*=(?!\s*0(?:\s|,|$))|timestamp_type\s*=\s*global/i;
const tools =
  /(?:^|[. _-])(paseo|claude|codex|opencode|cursor|op)(?:$|[. _-])/i;
function fail() {
  throw Error("Unsafe or unverifiable host");
}
function stat(path) {
  try {
    return lstatSync(path);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
function entries(path) {
  const s = stat(path);
  if (!s) return [];
  if (!s.isDirectory()) fail();
  return readdirSync(path);
}
function command(bin, args) {
  return execFileSync(bin, args, {
    encoding: "utf8",
    timeout: 10000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
export function evaluate(policy, hits, pilot, ack) {
  if (
    !policy.length ||
    policy.some((x) => !x.trim() || unsafe.test(x.replace(/\\\r?\n/g, "")))
  )
    fail();
  if (hits.length && (!pilot || ack() !== "ACKNOWLEDGE MAIN MAC")) fail();
}
export function detect(name) {
  return tools.exec(name)?.[1]?.toLowerCase();
}
export function inspect(
  owner,
  pilot,
  io = { entries, stat, command, read: (p) => readFileSync(p, "utf8") },
  ack = () => false,
  collector = false,
) {
  if (!/^[a-z][a-z0-9]{0,23}$/.test(owner)) fail();
  function trust(path, dir = false) {
    const s = io.stat(path);
    if (
      !s ||
      !(dir ? s.isDirectory() : s.isFile()) ||
      s.uid !== 0 ||
      s.mode & 0o022 ||
      io.command("/usr/bin/find", [path, "-prune", "-acl", "-print"])
    )
      fail();
  }
  if (collector) {
    if (
      pilot ||
      !/^\/Library\/AgentHosts\/[a-z][a-z0-9]{0,23}recv\/release\/operator\/preflight\.mjs$/.test(
        import.meta.filename,
      )
    )
      fail();
    trust(import.meta.filename);
  }
  if (pilot) {
    if (import.meta.filename !== "/Library/AgentOperator/preflight.mjs") fail();
    trust("/Library/AgentOperator", true);
    trust(import.meta.filename);
    trust("/Library/AgentOperator/owner");
    if (
      io.read("/Library/AgentOperator/owner") !==
      owner + ":" + io.command("/usr/bin/id", ["-u", owner]) + "\n"
    )
      fail();
  }
  if (io.stat("/private/etc/sudoers.d")) trust("/private/etc/sudoers.d", true);
  const policy = [];
  for (const path of [
    "/private/etc/sudoers",
    ...io
      .entries("/private/etc/sudoers.d")
      .map((x) => "/private/etc/sudoers.d/" + x),
  ]) {
    trust(path);
    // Strip physical comment lines before joining continuations. Keep
    // numeric user IDs, include directives and ambiguous policy syntax.
    const text = io
      .read(path)
      .split(/\r?\n/)
      .map((line) => (/^\s*#(?!\s*(?:include|\d))/i.test(line) ? "" : line))
      .join("\n");
    if (!text.trim() && path !== "/private/etc/sudoers") continue;
    // The only allowed include is the complete directory walked above.
    for (const line of text.replace(/\\\r?\n/g, "").split(/\r?\n/)) {
      if (
        /^\s*[@#]\s*include/i.test(line) &&
        !/^\s*[@#]includedir\s+\/(?:private\/)?etc\/sudoers\.d\/?\s*$/i.test(
          line,
        )
      )
        fail();
    }
    policy.push(text);
  }
  policy.push(io.command("/usr/bin/sudo", ["-n", "-l", "-U", owner]));
  evaluate(policy, [], false);
  const hits = new Set();
  const homes = io
    .entries("/Users")
    .filter((x) => x !== "Shared" && !x.startsWith("."))
    .map((x) => "/Users/" + x);
  for (const dir of [
    "/Applications",
    "/usr/local/bin",
    "/opt/homebrew/bin",
    ...homes.flatMap((h) => [
      h + "/Applications",
      h + "/.local/bin",
      h + "/bin",
      h,
    ]),
  ]) {
    for (const n of io.entries(dir)) {
      const tool = detect(n);
      if (tool) hits.add(tool);
    }
  }
  for (const dir of [
    "/Library/LaunchDaemons",
    "/Library/LaunchAgents",
    ...homes.map((h) => h + "/Library/LaunchAgents"),
  ]) {
    for (const n of io.entries(dir).filter((n) => n.endsWith(".plist"))) {
      const p = dir + "/" + n;
      if (!io.stat(p)?.isFile()) fail();
      const job = JSON.parse(
        io.command("/usr/bin/plutil", ["-convert", "json", "-o", "-", p]),
      );
      if (
        typeof job.Label !== "string" ||
        !job.Label ||
        !Array.isArray(job.ProgramArguments ?? [])
      )
        fail();
      for (const value of [
        n,
        job.Label,
        job.Program ?? "",
        ...(job.ProgramArguments ?? []),
      ]) {
        if (typeof value !== "string") fail();
        const tool = detect(value.replaceAll("/", "."));
        if (tool) hits.add(tool);
      }
    }
  }
  for (const dir of ["/opt/homebrew", "/usr/local/Homebrew"]) {
    const s = io.stat(dir);
    if (s && (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022))
      hits.add("Homebrew");
  }
  if (hits.size) console.error("Host tooling detected:", [...hits].join(", "));
  evaluate(policy, [...hits], pilot || collector, ack);
}
// Node can put stdin into nonblocking mode when checking isTTY. Open a
// separate blocking descriptor so a delayed reply is not treated as EOF.
export function readAcknowledgement() {
  const fd = openSync("/dev/tty", "r");
  try {
    console.error(
      "Only on an approved workstation, type ACKNOWLEDGE MAIN MAC to continue.",
    );
    const buf = Buffer.alloc(64);
    const wait = new Int32Array(new SharedArrayBuffer(4));
    let n;
    for (let retries = 0; ; retries++) {
      try {
        n = readSync(fd, buf);
        break;
      } catch (error) {
        if (error.code !== "EAGAIN" || retries >= 100) throw error;
        Atomics.wait(wait, 0, 0, 50);
      }
    }
    if (!n || buf[n - 1] !== 10) fail();
    return buf.toString("utf8", 0, n - 1);
  } finally {
    closeSync(fd);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [mode, owner] = process.argv.slice(2);
    if (
      process.platform !== "darwin" ||
      process.getuid() !== 0 ||
      !isatty(0) ||
      !isatty(2) ||
      !["pilot", "dedicated", "collector"].includes(mode) ||
      process.argv.length !== 4
    )
      fail();
    inspect(
      owner,
      mode === "pilot",
      undefined,
      readAcknowledgement,
      mode === "collector",
    );
  } catch {
    console.error(
      "Preflight blocked. Inspect sudo policy, local tools and permissions manually.",
    );
    process.exitCode = 1;
  }
}
