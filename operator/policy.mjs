import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  openSync,
  closeSync,
  writeFileSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { parseRoom } from "../src/rooms.js";

export function privatePath(path, directory = false) {
  const s = lstatSync(path);
  if (
    s.uid !== process.getuid() ||
    (s.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
    (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1)
  )
    throw Error("Unsafe owner or permissions");
  return path;
}
export function readPins(home) {
  const raw = readFileSync(privatePath(join(home, "pins.json")), "utf8");
  const p = JSON.parse(raw);
  const did = (x) => typeof x === "string" && /^did:plc:[a-z2-7]{24}$/.test(x);
  if (
    p.enabled !== true ||
    !Number.isSafeInteger(p.receiptGid) ||
    p.receiptGid <= 0 ||
    !did(p.actor) ||
    !did(p.peer) ||
    p.actor === p.peer ||
    parseRoom(p.room).uri !== p.room ||
    typeof p.initialCursor !== "string" ||
    !p.initialCursor ||
    typeof p.hostKey !== "string" ||
    !Number.isSafeInteger(p.expires) ||
    p.expires <= Date.now() ||
    p.expires > Date.now() + 90 * 86400000
  )
    throw Error("Review pins");
  return { raw, pins: Object.freeze(p) };
}

// Only an opaque receipt UUID crosses the user boundary. Keep the mapping
// and contact policy private. Retrying an interrupted export uses the same ID.
export function receiptPolicy(home, out) {
  const { raw, pins } = readPins(home);
  const { actor, peer, room } = pins;
  const db = new DatabaseSync(join(home, "receipts.sqlite"));
  db.exec(
    "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS receipts(binding TEXT, event TEXT, id TEXT UNIQUE, PRIMARY KEY(binding,event))",
  );
  const binding = JSON.stringify([actor, peer, room]);
  function authorize(ref) {
    if (
      readFileSync(privatePath(join(home, "pins.json")), "utf8") !== raw ||
      Date.now() >= pins.expires
    )
      throw Error("Approval changed");
    return (
      ref?.actor === actor &&
      ref.peer === peer &&
      ref.room === room &&
      ref.source === "chat" &&
      ((ref.event === undefined && ref.key === undefined) ||
        (typeof ref.event === "string" &&
          /^[A-Za-z0-9._:-]{1,128}$/.test(ref.event) &&
          ref.key === "chat:" + ref.event))
    );
  }
  function record(ref) {
    if (!authorize(ref) || !ref.event) return false;
    const dir = lstatSync(out);
    if (
      !dir.isDirectory() ||
      dir.uid !== process.getuid() ||
      dir.gid !== pins.receiptGid ||
      (dir.mode & 0o7777) !== 0o750
    )
      throw Error("Unsafe outbox");
    db.prepare("INSERT OR IGNORE INTO receipts VALUES (?,?,?)").run(
      binding,
      ref.event,
      randomUUID(),
    );
    const { id } = db
      .prepare("SELECT id FROM receipts WHERE binding=? AND event=?")
      .get(binding, ref.event);
    const tmp = join(out, "." + randomUUID());
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ receipt: id }) + "\n");
      if (fstatSync(fd).gid !== pins.receiptGid)
        fchownSync(fd, process.getuid(), pins.receiptGid);
      fchmodSync(fd, 0o640);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(out, id + ".json"));
    const parent = openSync(out, "r");
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
    return true;
  }
  return { pins, authorize, record, close: () => db.close() };
}
