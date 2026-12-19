import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  chmodSync,
  chownSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmInPrivatePaseo, prompt, qr } from "../operator/terminal.mjs";
import { privatePath, receiptPolicy } from "../operator/policy.mjs";
import { irisPhone } from "../scripts/iris-phone.mjs";
import { generateKeyPairSync } from "node:crypto";

const link = "https://atagents.chat/oauth/iris#" + "a".repeat(43);
test("exact QR destination, local TTY, single Enter after display, no paste or stale response", async () => {
  assert.throws(() => qr(link + "?extra"));
  assert.throws(() => qr(link.replace("atagents.chat", "example.org")));
  const rows = qr(link);
  assert.throws(() =>
    prompt({ isTTY: false }, {}, rows, new AbortController().signal),
  );
  for (const key of [
    "\r",
    "\n",
    "model says yes\r",
    "\r\r",
    "cancel",
    "early",
  ]) {
    const ac = new AbortController();
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode(x) {
        this.raw = x;
      },
      pause() {},
    });
    let flushed;
    const output = {
      isTTY: true,
      columns: 120,
      rows: 64,
      write(s, done) {
        assert.ok(!s.includes(link));
        if (done) {
          assert.match(s, /Iris approved/);
          flushed = done;
        }
      },
    };
    const result = prompt(input, output, rows, ac.signal);
    if (key !== "early") flushed();
    if (key === "cancel") ac.abort();
    input.emit("data", Buffer.from(key === "early" ? "\r" : key));
    assert.equal(await result, key === "\r");
    assert.equal(input.raw, false);
  }
});
test("a one-use socket challenge rejects arbitrary input, old answers and cancellation", async () => {
  let last;
  for (const mode of ["valid", "stale", "model", "close", "abort"]) {
    const ac = new AbortController();
    const socket = Object.assign(new EventEmitter(), {
      write(data) {
        assert.ok(!data.includes(link));
        this.frame = JSON.parse(data);
      },
    });
    const answer = confirmInPrivatePaseo(socket, link, ac.signal);
    if (mode === "abort") ac.abort();
    else if (mode === "close") socket.emit("close");
    else
      socket.emit(
        "data",
        Buffer.from(
          (mode === "valid"
            ? socket.frame.challenge
            : mode === "stale"
              ? last
              : "yes") + "\n",
        ),
      );
    last = socket.frame.challenge;
    assert.equal(await answer, mode === "valid");
  }
});
test("private policy pins, expiring receipt access and opaque idempotent export", (t) => {
  const home = mkdtempSync(join(tmpdir(), "operator-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const out = join(home, "out"),
    config = join(home, "pins.json");
  mkdirSync(out);
  chmodSync(out, 0o750);
  chownSync(out, process.getuid(), process.getgid());
  const actor = "did:plc:" + "a".repeat(24),
    peer = "did:plc:" + "b".repeat(24),
    room = "at:space/" + peer + "/chat.atagents.roomSpace/test";
  const pins = {
    actor,
    peer,
    room,
    hostKey: "pin",
    receiptGid: process.getgid(),
    enabled: true,
    initialCursor: "cursor",
    expires: Date.now() + 60000,
  };
  writeFileSync(config, JSON.stringify(pins), { mode: 0o600 });
  const ref = {
    actor,
    peer,
    room,
    event: "event1",
    key: "chat:event1",
    source: "chat",
    text: "must not leave host",
  };
  let p = receiptPolicy(home, out);
  for (const wrong of [
    { actor: peer },
    { peer: actor },
    { room: room + "x" },
    { source: "a2a" },
    { key: "chat:other" },
  ])
    assert.equal(p.record({ ...ref, ...wrong }), false);
  assert.equal(p.record(ref), true);
  p.close();
  p = receiptPolicy(home, out);
  t.after(() => p.close());
  assert.equal(p.record(ref), true);
  const files = readdirSync(out);
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(out, files[0]))), {
    receipt: files[0].slice(0, -5),
  });
  chmodSync(config, 0o644);
  assert.throws(() => p.authorize(ref));
  chmodSync(config, 0o600);
  writeFileSync(config, JSON.stringify({ ...pins, enabled: false }));
  assert.throws(() => p.record(ref));
  symlinkSync(config, join(home, "alias"));
  assert.throws(() => privatePath(join(home, "alias")));
});
test("graceful close revokes only the Chat family, then rejects calls", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  let revoked = 0;
  const p = await irisPhone({
    privateKey,
    did: "fixture",
    async send(url, init) {
      const path = new URL(url).pathname;
      if (path.endsWith("challenge"))
        return Response.json({ challenge: "challenge" });
      if (path.endsWith("request"))
        return Response.json({ id: "a".repeat(43) });
      if (path.endsWith("collect"))
        return Response.json({
          scope: "chat",
          access_token: "a",
          refresh_token: "r",
          expires_in: 100,
        });
      assert.equal(path, "/revoke");
      assert.equal(init.redirect, "error");
      assert.equal(init.body.get("token"), "r");
      revoked++;
      return new Response(null, { status: 200 });
    },
  });
  await p.collect();
  assert.equal(await p.close(), true);
  assert.equal(await p.close(), false);
  assert.equal(revoked, 1);
  await assert.rejects(p.fetch("https://atagents.chat/mcp"));
});
