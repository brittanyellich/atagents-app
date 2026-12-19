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
