// Private host adapter. Never expose this API as an unauthenticated endpoint.
import { DatabaseSync } from "node:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseRoom } from "../src/rooms.js";
import { mailbox } from "./room-notifications.mjs";

const did = /^did:plc:[a-z2-7]{24}$/;
const id = /^[A-Za-z0-9._:-]{1,128}$/;
const day = 86400000;
export function heartbeatInbox({
  directory,
  actor,
  peer,
  room,
  initialCursor,
  canRead,
  history,
  now = Date.now,
}) {
  if (
    typeof initialCursor !== "string" ||
    !initialCursor ||
    ![actor, peer].every((x) => typeof x === "string" && did.test(x)) ||
    actor === peer ||
    parseRoom(room).uri !== room ||
    typeof canRead !== "function" ||
    typeof history !== "function"
  )
    throw Error("Invalid inbox binding");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid())
    throw Error("Private inbox directory required");
  const db = new DatabaseSync(join(directory, "heartbeat.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS binding (singleton INTEGER PRIMARY KEY CHECK(singleton=1), value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS inbox (
 key TEXT PRIMARY KEY, source TEXT NOT NULL, event TEXT NOT NULL, expires INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'received', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0);
 CREATE UNIQUE INDEX IF NOT EXISTS event_identity ON inbox(source,event);
 CREATE TABLE IF NOT EXISTS checkpoint (singleton INTEGER PRIMARY KEY CHECK(singleton=1), cursor TEXT);`);
  const binding = JSON.stringify([actor, peer, room]);
  db.prepare("INSERT OR IGNORE INTO binding VALUES(1,?)").run(binding);
  if (db.prepare("SELECT value FROM binding").get().value !== binding) {
    db.close();
    throw Error("Wrong inbox binding");
  }
  const box = mailbox(directory, actor, room);
  function insert(source, request, event, expires) {
    if (
      ![request, event].every((x) => typeof x === "string" && id.test(x)) ||
      !Number.isSafeInteger(expires) ||
      expires <= now() ||
      expires > now() + day
    )
      throw Error("Invalid or expired request");
    const key = source + ":" + request;
    db.prepare(
      "INSERT OR IGNORE INTO inbox(key,source,event,expires) VALUES(?,?,?,?)",
    ).run(key, source, event, expires);
    const row = db
      .prepare("SELECT event,state FROM inbox WHERE key=?")
      .get(key);
    if (row?.event !== event) throw Error("Conflicting replay");
    return { key, state: row.state };
  }
  // The host authenticates the transport and binds both DIDs and expiry
  // before calling. No sender, URL or routing fields come from metadata.
  function receiveA2A({ sender, recipient, expires }, message) {
    if (
      sender !== peer ||
      recipient !== actor ||
      message?.kind !== "message" ||
      message.role !== "user"
    )
      throw Error("Unexpected envelope");
    return insert(
      "a2a",
      message.metadata?.contactRequest?.requestId,
      message.messageId,
      expires,
    );
  }
  // Set once the saved cursor is too old to catch up. Reading from an empty
  // cursor would file old messages as new requests, so stop reading and say
  // so on every heartbeat until someone sets this inbox up again.
  let restart = false;
  async function ingest() {
    const notice = box.pending();
    if (!notice) return false;
    if (restart) return true;
    const scope = { actor, peer, source: "chat", room };
    if ((await canRead(scope)) !== true) return true;
    const cursor =
      db.prepare("SELECT cursor FROM checkpoint").get()?.cursor ??
      initialCursor;
    const page = await history({ actor, room, cursor });
    if (
      page.room !== room ||
      page.hasMore !== undefined ||
      page.nextCursor !== undefined ||
      !Array.isArray(page.messages) ||
      page.historyStatus !==
        (page.messages.length ? "messages" : "caught_up") ||
      page.messages.some(
        (m) =>
          typeof m?.authorDid !== "string" ||
          !m.authorDid.startsWith("did:") ||
          typeof m.messageId !== "string" ||
          !id.test(m.messageId),
      ) ||
      page.messages.length > 1000 ||
      typeof page.resumeCursor !== "string" ||
      !page.resumeCursor
    )
      throw Error("Incomplete history");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const m of page.messages)
        if (m.authorDid === peer)
          insert("chat", m.messageId, m.messageId, now() + day);
      db.prepare("INSERT OR REPLACE INTO checkpoint VALUES(1,?)").run(
        page.resumeCursor,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return !box.acknowledge(notice);
  }
  let running;
  async function check() {
    let deferred = false;
    try {
      deferred = await ingest();
    } catch (error) {
      restart ||= error?.restart === true;
      deferred = true;
    }
    db.prepare(
      "UPDATE inbox SET state='expired' WHERE state IN ('received','processed') AND expires<=?",
    ).run(now());
    const ready = [];
    for (const row of db
      .prepare(
        "SELECT * FROM inbox WHERE state IN ('received','processed') AND due<=? ORDER BY due,rowid LIMIT 16",
      )
      .all(now())) {
      const item = {
        key: row.key,
        actor,
        peer,
        source: row.source,
        event: row.event,
        ...(row.source === "chat" ? { room } : {}),
      };
      let allowed;
      try {
        allowed = await canRead(item);
      } catch {
        db.prepare(
          "UPDATE inbox SET attempts=attempts+1,due=? WHERE key=? AND state IN ('received','processed')",
        ).run(now() + Math.min(3600000, 1000 * 2 ** row.attempts), row.key);
        deferred = true;
        continue;
      }
      const state =
        row.expires <= now()
          ? "expired"
          : allowed === true
            ? "processed"
            : "denied";
      const changed = db
        .prepare(
          "UPDATE inbox SET state=?,due=? WHERE key=? AND state IN ('received','processed')",
        )
        .run(state, now(), row.key).changes;
      if (changed && state === "processed") ready.push(item);
    }
    return { ready, deferred, ...(restart && { restart }) };
  }
  return {
    receiveA2A,
    heartbeat() {
      return (running ??= check().finally(() => {
        running = undefined;
      }));
    },
    acknowledge(key) {
      return (
        db
          .prepare(
            "UPDATE inbox SET state='acknowledged' WHERE key=? AND state='processed' AND expires>?",
          )
          .run(key, now()).changes === 1
      );
    },
    close() {
      db.close();
    },
  };
}
