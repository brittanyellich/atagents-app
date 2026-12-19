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
