import { lstatSync, readFileSync } from "node:fs";

// The caller cannot nominate an owner. sudo supplies both original IDs.
// The trusted helper passes them through an otherwise empty environment.
export function checkOwner(directory, file, pin, name, uid) {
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
    name === "irishost" ||
    typeof uid !== "string" ||
    !/^[1-9][0-9]{2,9}$/.test(uid) ||
    Number(uid) < 501 ||
    pin !== name + ":" + uid + "\n"
  )
    throw Error("Operator mismatch");
}

export function requireOwner() {
  const dir = "/Library/IrisHost";
  const path = dir + "/owner";
  const directory = lstatSync(dir);
  const file = lstatSync(path);
  if (!directory.isDirectory() || !file.isFile() || file.size > 64)
    throw Error();
  checkOwner(
    directory,
    file,
    readFileSync(path, "utf8"),
    process.env.IRIS_OPERATOR,
    process.env.IRIS_OPERATOR_UID,
  );
}
