import { execFileSync } from "node:child_process";
import { rejectAcl, verifyQueueGroup, verifyReceiver } from "./receipt-acl.mjs";
import { userInfo } from "node:os";
import { isIPv4 } from "node:net";
import {
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  watch,
  opendirSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import {
  requireSafe,
  valid,
  send,
  collector,
  publish,
  readHint,
  ledger,
} from "./receipts.mjs";

process.umask(0o077);
const { username, homedir, uid } = userInfo();
function checked(path, user, mode, dir = false) {
  rejectAcl(path);
  const s = lstatSync(path);
  requireSafe(
    s.uid === user &&
      (s.mode & 0o7777) === mode &&
      (dir ? s.isDirectory() : s.isFile() && s.nlink === 1),
  );
  return s;
}
function status(state) {
  const file = homedir + "/." + randomUUID();
  writeFileSync(file, new Date().toISOString() + " " + state + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(file, homedir + "/receipt-status");
}
function main() {
  requireSafe(
    process.platform === "darwin" &&
      uid >= 501 &&
      /^[a-z][a-z0-9]{0,23}(send|recv)$/.test(username) &&
      homedir === "/Users/" + username,
  );
  checked(homedir, uid, 0o700, true);
  const root = "/Library/AgentReceipts";
  checked(root, 0, 0o755, true);
  const file = root + "/" + username + ".json";
  checked(file, 0, 0o644);
  const raw = readFileSync(file, "utf8");
  const cfg = JSON.parse(raw);
  const sender = username.endsWith("send");
  const agent = username.slice(0, -4);
  requireSafe(
    cfg.enabled === true &&
      cfg.account === username &&
      typeof cfg.owner === "string" &&
      cfg.owner !== username &&
      /^[a-z][a-z0-9]{0,23}$/.test(cfg.owner) &&
      cfg.ownerUid !== uid &&
      cfg.ownerUid >= 501 &&
      Number.isInteger(cfg.ownerUid) &&
      Number.isInteger(cfg.port) &&
      cfg.port >= 1024 &&
      cfg.port <= 65535 &&
      isIPv4(cfg.address) &&
      cfg.address.startsWith("100.") &&
      +cfg.address.split(".")[1] >= 64 &&
      +cfg.address.split(".")[1] < 128,
  );
  const uidOf = (name) =>
    Number(
      execFileSync("/usr/bin/id", ["-u", name], {
        encoding: "utf8",
        timeout: 5000,
      }),
    );
  requireSafe(uidOf(cfg.owner) === cfg.ownerUid);
  if (sender) {
    requireSafe(
      uidOf(agent + "host") === cfg.hostUid && cfg.hostUid !== cfg.ownerUid,
    );
    const pin = "/Library/AgentHosts/" + agent + "host/owner";
    checked(pin, 0, 0o644);
    requireSafe(
      readFileSync(pin, "utf8") === cfg.owner + ":" + cfg.ownerUid + "\n",
    );
  }
  checked(homedir + "/cert.pem", uid, 0o600);
  checked(homedir + "/key.pem", uid, 0o600);
  cfg.key = readFileSync(homedir + "/key.pem");
  cfg.cert = readFileSync(homedir + "/cert.pem");
  const out = sender
    ? "/Library/AgentReceipts-" + agent + "host"
    : "/Library/AgentQueue-" + username;
  function verify() {
    if (!sender) {
      verifyReceiver(username, uid);
      verifyQueueGroup(cfg);
    }
    checked(root, 0, 0o755, true);
    checked(file, 0, 0o644);
    requireSafe(readFileSync(file, "utf8") === raw);
    const writer = sender ? cfg.hostUid : uid;
    requireSafe(
      Number.isInteger(writer) &&
        writer >= 501 &&
        (!sender || writer !== uid) &&
        cfg.gid >= 501 &&
        checked(out, writer, 0o750, true).gid === cfg.gid,
    );
  }
  verify();
  const db = ledger(homedir + "/receipts.sqlite");
  status("starting");
  if (!sender) {
    const server = collector(
      cfg,
      {
        has(id) {
          verify();
          return db.has(id);
        },
        mark: (id) => db.mark(id),
      },
      (id) => {
        verify();
        publish(out, cfg.gid, id);
      },
      () => status("publication-blocked"),
    );
    server.listen(cfg.port, cfg.address, () => status("listening"));
    return;
  }
  let working = false,
    dirty = false,
    delay = 1000,
    waiting = false;
  async function drain() {
    dirty = true;
    if (working || waiting) return;
    working = true;
    try {
      do {
        dirty = false;
        verify();
        const queue = [];
        const entries = opendirSync(out);
        try {
          let item;
          while ((item = entries.readSync())) {
            if (!item.name.endsWith(".json")) continue;
            const id = item.name.slice(0, -5);
            requireSafe(valid(id));
            if (db.has(id)) continue;
            requireSafe(queue.length < 10000);
            queue.push(id);
          }
        } finally {
          entries.closeSync();
        }
        for (const id of queue) {
          verify();
          const time = readHint(
            out + "/" + id + ".json",
            id,
            cfg.hostUid,
            cfg.gid,
          );
          requireSafe(time <= Date.now() && Date.now() - time < 7 * 86400000);
          try {
            await send(cfg, id);
          } catch (e) {
            if (
              ![
                "RATE_LIMIT",
                "ECONNREFUSED",
                "ECONNRESET",
                "ETIMEDOUT",
                "ENETUNREACH",
                "EHOSTUNREACH",
                "ABORT_ERR",
              ].includes(e.code)
            )
              throw e;
            status("delivery-delayed");
            waiting = true;
            setTimeout(
              () => {
                waiting = false;
                void drain().catch(block);
              },
              delay + Math.random() * 1000,
            );
            delay = Math.min(300000, delay * 2);
            return;
          }
          db.mark(id);
          delay = 1000;
        }
        status("ready");
      } while (dirty);
    } finally {
      working = false;
    }
  }
  const watcher = watch(out, () => {
    void drain().catch(block);
  });
  watcher.on("error", () => {
    throw Error();
  });
  void drain().catch(block);
}
function block() {
  try {
    if (process.getuid() >= 501) {
      checked(homedir, uid, 0o700, true);
      status("blocked");
    }
  } finally {
    process.exit(1);
  }
}
process.on("uncaughtException", block);
main();
