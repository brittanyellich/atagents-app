import { lstatSync, readFileSync } from "node:fs";

// The caller cannot nominate an owner. sudo supplies both original IDs.
// The trusted helper passes them through an otherwise empty environment.
export function checkOwner(directory, file, pin, name, uid, account) {
  if (
    !directory.isDirectory() ||
    directory.uid !== 0 ||
    directory.mode & 0o022 ||
    !file.isFile() ||
    file.uid !== 0 ||
    file.nlink !== 1 ||
    (file.mode & 0o7777) !== 0o644 ||
    typeof name !== "string" ||
    !/^[a-z][a-z0-9]{0,23}$/.test(name) ||
    name === account ||
    typeof uid !== "string" ||
    !/^[1-9][0-9]{2,9}$/.test(uid) ||
    Number(uid) < 501 ||
    pin !== name + ":" + uid + "\n"
  )
    throw Error("Operator mismatch");
}

export function parseHost(raw) {
  if (!/^[a-z][a-z0-9]{0,23}host\n$/.test(raw))
    throw Error("Invalid host binding");
  return raw.slice(0, -1);
}
export function readHost() {
  const root = "/Library/AgentOperator";
  const directory = lstatSync(root);
  if (!directory.isDirectory() || directory.uid !== 0 || directory.mode & 0o022)
    throw Error();
  const path = root + "/host";
  const f = lstatSync(path);
  if (
    !f.isFile() ||
    f.uid !== 0 ||
    f.nlink !== 1 ||
    (f.mode & 0o7777) !== 0o644 ||
    f.size > 32
  )
    throw Error();
  return parseHost(readFileSync(path, "utf8"));
}
export function requireOwner() {
  const dir = "/Library/AgentOperator";
  const path = dir + "/owner";
  const directory = lstatSync(dir);
  const file = lstatSync(path);
  if (!directory.isDirectory() || !file.isFile() || file.size > 64)
    throw Error();
  checkOwner(
    directory,
    file,
    readFileSync(path, "utf8"),
    process.env.AGENT_OPERATOR,
    process.env.AGENT_OPERATOR_UID,
    readHost(),
  );
}
