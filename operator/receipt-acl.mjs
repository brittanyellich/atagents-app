import { execFileSync } from "node:child_process";

// Prune after the named object. Do not walk the contents of private queues.
export function rejectAcl(path, run = execFileSync) {
  const output = run("/usr/bin/find", [path, "-prune", "-acl", "-print"], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (output !== "") throw Error("Unexpected access control list");
}

export function verifyReceiver(name, uid, run = execFileSync) {
  const options = {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  };
  const groups = run("/usr/bin/id", ["-Gn", name], options).trim().split(/\s+/);
  if (
    !groups[0] ||
    groups.includes("admin") ||
    run("/usr/bin/id", ["-u", name], options).trim() !== String(uid) ||
    run(
      "/usr/bin/dscl",
      [".", "-read", "/Users/" + name, "UserShell"],
      options,
    ).trim() !== "UserShell: /usr/bin/false"
  )
    throw Error("Receiver account changed");
}

export function verifyQueueGroup({ owner, ownerUid, gid }, run = execFileSync) {
  const ds = (...args) =>
    run("/usr/bin/dscl", [".", ...args], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const user = "/Users/" + owner,
    group = owner + "-refs",
    record = "/Groups/" + group;
  const matching = ds("-search", "/Groups", "PrimaryGroupID", String(gid));
  const uuid = ds("-read", user, "GeneratedUID").match(
    /^GeneratedUID: ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i,
  )?.[1];
  if (
    !uuid ||
    ds("-read", user, "UniqueID") !== "UniqueID: " + ownerUid ||
    ds("-read", record, "PrimaryGroupID") !== "PrimaryGroupID: " + gid ||
    ds("-read", record, "GroupMembership") !== "GroupMembership: " + owner ||
    ds("-read", record, "GroupMembers") !== "GroupMembers: " + uuid ||
    /^NestedGroups:/m.test(ds("-read", record)) ||
    ds("-search", "/Users", "PrimaryGroupID", String(gid)) !== "" ||
    matching.split(/\s+/)[0] !== group ||
    matching.includes("\n")
  )
    throw Error("Queue membership changed");
}
