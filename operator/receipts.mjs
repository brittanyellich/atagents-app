import { X509Certificate, createHash, randomUUID } from "node:crypto";
import { createServer, request } from "node:https";
import { DatabaseSync } from "node:sqlite";
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  writeFileSync,
  fsyncSync,
  fchmodSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";

export function requireSafe(ok) {
  if (!ok) throw Error("invalid receipt configuration");
}
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function valid(id) {
  return typeof id === "string" && uuid.test(id);
}
export function fingerprint(cert) {
  const x = new X509Certificate(cert);
  requireSafe(
    !x.ca &&
      x.verify(x.publicKey) &&
      x.subject === x.issuer &&
      x.validFromDate <= new Date() &&
      x.validToDate > new Date(),
  );
  return createHash("sha256")
    .update(x.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
}
function tls(cfg) {
  requireSafe(
    fingerprint(cfg.ca) === cfg.pin && fingerprint(cfg.cert) !== cfg.pin,
  );
  return {
    key: cfg.key,
    cert: cfg.cert,
    ca: cfg.ca,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxHeaderSize: 2048,
  };
}
export function send(cfg, id) {
  requireSafe(valid(id));
  const options = tls(cfg);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...options,
        host: cfg.address,
        port: cfg.port,
        method: "POST",
        path: "/receipt",
        agent: false,
        signal: AbortSignal.timeout(8000),
        checkServerIdentity: (_, cert) => {
          try {
            if (fingerprint(cert.raw) === cfg.pin) return undefined;
          } catch {}
          return Error("pin");
        },
        headers: {
          "Content-Length": 36,
          "Content-Type": "text/plain",
          Connection: "close",
        },
      },
      (res) => {
        const ok =
          res.statusCode === 204 &&
          !res.headers["transfer-encoding"] &&
          !res.headers["content-length"] &&
          !res.headers.location;
        res.destroy();
        if (ok) resolve();
        else if (res.statusCode === 429)
          reject(Object.assign(Error("limited"), { code: "RATE_LIMIT" }));
        else reject(Error("denied"));
      },
    );
    req.on("error", reject);
    req.end(id);
  });
}
// Private DB and publication queue are scoped to one immutable recipient.
export function ledger(file) {
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, created INTEGER NOT NULL)",
  );
  const has = db.prepare("SELECT 1 FROM seen WHERE id=?");
  const insert = db.prepare("INSERT OR IGNORE INTO seen VALUES(?,?)");
  return {
    has: (id) => !!has.get(id),
    mark: (id) => insert.run(id, Date.now()),
    close: () => db.close(),
  };
}
export function publish(dir, gid, id) {
  requireSafe(valid(id));
  const tmp = join(dir, "." + randomUUID());
  const fd = openSync(tmp, "wx", 0o600);
  try {
    requireSafe(fstatSync(fd).gid === gid);
    writeFileSync(fd, JSON.stringify({ receipt: id }) + "\n");
    fchmodSync(fd, 0o640);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, id + ".json"));
  const parent = openSync(dir, "r");
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}
export function readHint(path, id, uid, gid) {
  requireSafe(valid(id));
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    const body = JSON.stringify({ receipt: id }) + "\n";
    requireSafe(
      s.isFile() &&
        s.nlink === 1 &&
        s.uid === uid &&
        s.gid === gid &&
        (s.mode & 0o7777) === 0o640 &&
        s.size === body.length,
    );
    const bytes = Buffer.alloc(body.length + 1);
    requireSafe(
      readSync(fd, bytes) === body.length &&
        bytes.subarray(0, body.length).toString("utf8") === body,
    );
    return s.mtimeMs;
  } finally {
    closeSync(fd);
  }
}
export function collector(cfg, db, write, alert) {
  let start = Date.now(),
    count = 0;
  const server = createServer(
    {
      ...tls(cfg),
      requestCert: true,
      handshakeTimeout: 5000,
      requestTimeout: 8000,
      headersTimeout: 5000,
    },
    (req, res) => {
      const deny = () => {
        res.writeHead(403, { Connection: "close" });
        res.end();
      };
      try {
        if (Date.now() - start >= 60000) {
          count = 0;
          start = Date.now();
        }
        if (++count > 120) {
          res.writeHead(429, { Connection: "close" });
          res.end();
          return;
        }
        if (
          !req.socket.authorized ||
          fingerprint(req.socket.getPeerCertificate().raw) !== cfg.pin ||
          req.method !== "POST" ||
          req.url !== "/receipt" ||
          req.headers["content-length"] !== "36" ||
          req.headers["content-type"] !== "text/plain" ||
          req.headers["transfer-encoding"] ||
          req.headers.expect
        )
          return deny();
        let body = "";
        req.on("error", () => res.destroy());
        req.on("data", (chunk) => {
          body += chunk.toString("latin1");
        });
        req.on("end", () => {
          if (!valid(body) || !req.complete) return deny();
          try {
            if (!db.has(body)) {
              write(body);
              db.mark(body);
            }
            res.writeHead(204, { Connection: "close" });
            res.end();
          } catch {
            alert();
            deny();
          }
        });
      } catch {
        deny();
      }
    },
  );
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(10000, (s) => s.destroy());
  server.on("checkContinue", (_, res) => res.destroy());
  return server;
}
