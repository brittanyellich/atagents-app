import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

function plan(...args) {
  return spawnSync("/bin/sh", ["operator/setup-agent-host", ...args], {
    encoding: "utf8",
    env: { AGENT_HOST_PLAN_ONLY: "1" },
  });
}
test("separate user, release, plist and receipt directory per agent, group per owner", () => {
  const a = plan("alex", "blue"),
    b = plan("alex", "green"),
    c = plan("sam", "blue");
  for (const p of [a, b, c]) assert.equal(p.status, 0);
  assert.deepEqual(a.stdout.trim().split("\n"), [
    "alex",
    "bluehost",
    "alex-refs",
    "/Users/bluehost",
    "/Library/AgentReceipts-bluehost",
    "/Library/LaunchDaemons/chat.atagents.bluehost.plist",
    "/Library/AgentHosts/bluehost/release/operator/main.mjs",
    "bluesend",
    "blue-sendrefs",
  ]);
  assert.match(b.stdout, /alex-refs/);
  assert.doesNotMatch(b.stdout, /bluehost/);
  assert.match(c.stdout, /sam-refs/);
});
test("reject ambiguous identities, reserved accounts and command injection before provisioning", () => {
  for (const name of [
    "",
    "root",
    "daemon",
    "-h",
    "../bad",
    "a\nb",
    "a;b",
    "a b",
    "9x",
    "a".repeat(25),
  ]) {
    assert.notEqual(plan(name, "blue").status, 0);
    assert.notEqual(plan("alex", name).status, 0);
  }
  assert.notEqual(plan("bluehost", "blue").status, 0);
});

import { readFileSync } from "node:fs";
const source = readFileSync("operator/setup-agent-host", "utf8");
function fixture(name, env) {
  const start = source.indexOf(name + "() {");
  assert.ok(start > 0);
  const body = source.slice(start, source.indexOf("\n}", start) + 2);
  return spawnSync(
    "/bin/sh",
    [
      "-c",
      [
        "set -eu",
        "fail() { exit 1; }",
        "host=${account:-bluehost}",
        "tmp=fixture",
        'sysadminctl() { echo "$tokenStatus" >&2; }',
        'dscl() { echo "GeneratedUID: 11111111-1111-1111-1111-111111111111"; }',
        'fdesetup() { echo "$rows"; return "$rc"; }',
        'plutil() { case "$2" in Disabled) echo "$d";; RunAtLoad) echo "$r";; *) exit 1;; esac; }',
        'dseditgroup() { echo "$membershipResult"; return "${lookup:-0}"; }',
        'if [ -n "${shellResult:-}" ]; then dscl() { echo "$shellResult"; }; fi',
        body,
        name,
      ].join("\n"),
    ],
    { env: { PATH: "/usr/bin:/bin", rc: "0", ...env } },
  ).status;
}
test("boot access requires explicit exclusion by name and UUID", () => {
  const tokenStatus =
    "2026 sysadminctl[12:34] Secure token is DISABLED for user bluehost";
  const rows = "alex,22222222-2222-2222-2222-222222222222";
  const check = (opts) =>
    fixture("check_boot_access", { tokenStatus, rows, ...opts });
  assert.equal(check({}), 0);
  for (const opts of [
    { rc: "1" },
    { rows: "" },
    { rows: "bad" },
    { rows: rows.replace("alex", "BLUEHOST") },
    { rows: rows.replaceAll("2", "1") },
    { tokenStatus: "unknown" },
    { tokenStatus: tokenStatus.replace("DISABLED", "ENABLED") },
    { tokenStatus: tokenStatus + "2" },
  ])
    assert.notEqual(check(opts), 0);
});
test("template drift cannot install a job without both safe flags", () => {
  for (const d of ["true", "false", ""])
    for (const r of ["true", "false", ""])
      assert.equal(
        fixture("check_plist", { d, r }) === 0,
        d === "true" && r === "false",
      );
});
test("a rejected render never reaches the launch directory", () => {
  const render = source.indexOf('tmp=$(mktemp "$runtime/provisioning/');
  const check = source.indexOf("\ncheck_plist\n", render);
  const publish = source.indexOf('ln "$tmp" "$plist"', render);
  assert.ok(render > 0 && check > render && publish > check);
  assert.doesNotMatch(source, /mktemp .*LaunchDaemons/);
  assert.match(source.slice(render, check), /trap .*unlink.*EXIT/);
});

test("service template is disabled and renders only the selected identities", () => {
  const template = readFileSync("operator/agent-host.plist.in", "utf8");
  assert.match(template, /<key>Disabled<\/key><true\/>/);
  assert.match(template, /<key>RunAtLoad<\/key><false\/>/);
  const command = source.slice(
    source.indexOf("sed -e "),
    source.indexOf(' > "$tmp"', source.indexOf("sed -e ")),
  );
  for (const agent of ["first", "second"]) {
    const host = agent + "host";
    const result = spawnSync("/bin/sh", ["-c", command], {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        template: "operator/agent-host.plist.in",
        host,
        owner: "owner",
        node: "/runtime/node",
        home: "/homes/" + host,
        runtime: "/runtime",
        label: "job." + agent,
      },
    });
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /@[A-Z]+@/);
    assert.ok(
      result.stdout.includes(
        "<key>UserName</key><string>" + host + "</string>",
      ),
    );
    assert.ok(
      result.stdout.includes(
        "<string>/runtime/release/operator/main.mjs</string>",
      ),
    );
  }
});
test("collector plans select a distinct receiver and queue only", () => {
  const result = plan("--collector", "sample", "blue");
  assert.equal(result.status, 0);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "sample",
    "bluerecv",
    "sample-refs",
    "/Users/bluerecv",
    "/Library/AgentQueue-bluerecv",
    "/Library/AgentHosts/bluerecv/release/operator/receipt-service.mjs",
  ]);
  assert.notEqual(plan("--collector", "bluerecv", "blue").status, 0);
  assert.notEqual(plan("--collector", "sample", "../bad").status, 0);
});
test("receiver requires explicit non-admin, disabled shell, no token or unlock", () => {
  const account = "bluerecv";
  const check = (opts) =>
    fixture("check_account_restrictions", {
      account,
      membershipResult: "no bluerecv is NOT a member of admin",
      shellResult: "UserShell: /usr/bin/false",
      ...opts,
    });
  assert.equal(check({}), 0);
  for (const diff of [
    { membershipResult: "yes bluerecv is a member of admin" },
    { lookup: "1" },
    { shellResult: "UserShell: /bin/sh" },
  ])
    assert.notEqual(check(diff), 0);
  const tokenStatus = "Secure token is DISABLED for user bluerecv",
    rows = "sample,22222222-2222-2222-2222-222222222222";
  const boot = (opts) =>
    fixture("check_boot_access", { account, tokenStatus, rows, ...opts });
  assert.equal(boot({}), 0);
  assert.notEqual(
    boot({ tokenStatus: tokenStatus.replace("DISABLED", "ENABLED") }),
    0,
  );
  assert.notEqual(boot({ rows: rows.replace("sample", account) }), 0);
});
test("runtime permission checks cannot change the installation mode", () => {
  const start = source.indexOf("trusted() ");
  const end = source.indexOf("check_account_restrictions() {", start);
  assert.ok(start >= 0 && end > start);
  for (const mode of ["collector", "dedicated"]) {
    const cmd = [
      "set -eu",
      "fail(){ exit 1; }",
      'stat(){ case "$2" in %u) echo 0;; %Lp) echo 755;; *) exit 1;; esac; }',
      "ls(){ echo fixture; }",
      source.slice(start, end),
      "trusted fixture",
      'printf "%s" "$mode"',
    ].join("\n");
    const r = spawnSync("/bin/sh", ["-c", cmd], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", mode },
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, mode);
  }
});
test("collector install and audit reject queue ownership, mode and ACL drift", () => {
  const start = source.indexOf("check_queue() {");
  const fn = source.slice(start, source.indexOf("\n}", start) + 2);
  assert.equal(source.match(/^  check_queue$/gm).length, 2);
  const check = (
    metadata = "7001:7002:750",
    acl = "",
    rc = "0",
    out = ".",
    homeMode = "7001:700",
  ) =>
    spawnSync(
      "/bin/sh",
      [
        "-c",
        [
          "set -eu",
          "fail(){ exit 1; }",
          "host=fixture; gid=7002; home=.",
          'stat(){ if [ "$2" = %u:%Lp ]; then echo "$homeMode"; else echo "$metadata"; fi; }',
          "id(){ echo 7001; }",
          'find(){ echo "$acl"; return "$rc"; }',
          fn,
          "check_queue",
        ].join("\n"),
      ],
      { env: { out, metadata, acl, rc, homeMode, PATH: "/usr/bin:/bin" } },
    ).status;
  assert.equal(check(), 0);
  for (const metadata of ["7003:7002:750", "7001:7003:750", "7001:7002:755"])
    assert.notEqual(check(metadata), 0);
  assert.notEqual(check(undefined, "", "0", ".", "7001:755"), 0);
  assert.notEqual(check(undefined, "unexpected"), 0);
  assert.notEqual(check(undefined, "", "1"), 0);
  assert.notEqual(check(undefined, "", "0", "package.json"), 0);
});
