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
