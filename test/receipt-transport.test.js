import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  collector,
  fingerprint,
  send,
  readHint,
  publish,
  ledger,
  valid,
} from "../operator/receipts.mjs";

function temp(t) {
  const dir = mkdtempSync(tmpdir() + "/hints-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function pair(dir, name) {
  const cfg = dir + "/fixture.cnf";
  writeFileSync(
    cfg,
    "[req]\ndistinguished_name=dn\nx509_extensions=v3\n[dn]\n[v3]\nbasicConstraints=critical,CA:FALSE\n",
  );
  const key = dir + "/" + name + ".key",
    cert = dir + "/" + name + ".crt";
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=" + name,
      "-config",
      cfg,
    ],
    { stdio: "ignore" },
  );
  return { cert: readFileSync(cert), key: readFileSync(key) };
}
test("only pinned peers exchange UUIDs and repeats are idempotent after restart", async (t) => {
  const dir = temp(t);
  const a = pair(dir, "sender"),
    b = pair(dir, "collector"),
    other = pair(dir, "other");
  const path = dir + "/state";
  let db = ledger(path);
  const accepted = [];
  const server = collector(
    { ...b, ca: a.cert, pin: fingerprint(a.cert) },
    { has: (id) => db.has(id), mark: (id) => db.mark(id) },
    (id) => accepted.push(id),
    () => assert.fail(),
  );
  t.after(() => {
    server.close();
    db.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const opts = {
    ...a,
    ca: b.cert,
    pin: fingerprint(b.cert),
    address: "127.0.0.1",
    port: server.address().port,
  };
  const id = randomUUID();
  await send(opts, id);
  db.close();
  db = ledger(path);
  await send(opts, id);
  await assert.rejects(send({ ...opts, ...other }, randomUUID()));
  await assert.rejects(
    send(
      { ...opts, ca: other.cert, pin: fingerprint(other.cert) },
      randomUUID(),
    ),
  );
  assert.throws(() => send({ ...opts, pin: "bad" }, randomUUID()));
  assert.deepEqual(accepted, [id]);
});
test("publish a canonical opaque record only and reject substituted files", (t) => {
  const dir = temp(t),
    id = randomUUID(),
    gid = statSync(dir).gid,
    uid = process.getuid();
  for (const bad of ["../secret", id + "\n", id.toUpperCase()])
    assert.equal(valid(bad), false);
  publish(dir, gid, id);
  const path = dir + "/" + id + ".json";
  assert.ok(readHint(path, id, uid, gid));
  assert.throws(() => readHint(path, id, uid + 1, gid));
  symlinkSync(path, dir + "/alias");
  assert.throws(() => readHint(dir + "/alias", id, uid, gid));
  writeFileSync(path, JSON.stringify({ receipt: randomUUID() }) + "\n");
  assert.throws(() => readHint(path, id, uid, gid));
});
import { receiptPolicy } from "../operator/receipt-policy.mjs";
test("only a distinct management device may initiate administrative access", () => {
  const p = receiptPolicy("tag:source", "tag:sink", "tag:manage", 12345);
  assert.deepEqual(
    p.grants.filter((g) => g.dst.includes("tag:source")),
    [{ src: ["tag:manage"], dst: ["tag:source"], ip: ["tcp:22"] }],
  );
  assert.ok(
    p.tests.some(
      (t) => t.src === "tag:sink" && t.deny.includes("tag:source:22"),
    ),
  );
  for (const bad of ["tag:sink", "*", "user@example.invalid"])
    assert.throws(() => receiptPolicy("tag:source", "tag:sink", bad, 12345));
});
