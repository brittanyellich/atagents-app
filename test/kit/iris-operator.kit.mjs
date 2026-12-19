// Requires the phone adapter and server from #42 plus a disposable local PDS.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { operate } from "../../operator/service.mjs";
import { EventEmitter } from "node:events";
import {
  writeFileSync,
  mkdirSync,
  chmodSync,
  chownSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const root =
  process.env.IRIS_TEST_CHECKOUT ?? new URL("../../", import.meta.url).pathname;
const pds = process.env.ATAGENTS_PDS;
test(
  "operator isolates receipts, handles live hints and revokes Chat on policy removal",
  {
    timeout: 20000,
    skip: !pds || !existsSync(join(root, "scripts/iris-phone.mjs")),
  },
  async (t) => {
    assert.match(pds, /^http:\/\/127\.0\.0\.1:\d+\/?$/);
    const load = (path) => import(join(root, path));
    const { account, world } = await load("test/kit/pds.mjs");
    const { approve } = await load("test/kit/consent.mjs");
    const { createApp } = await load("src/app.js");
    const { createEvents } = await load("src/events.js");
    const { irisPhone } = await load("scripts/iris-phone.mjs");
    const server = createServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const local = "http://127.0.0.1:" + server.address().port;
    const origin = "https://atagents.chat";
    const directory = mkdtempSync(join(tmpdir(), "host-fixture-"));
    const stop = new AbortController();
    let running;
    t.after(async () => {
      stop.abort();
      await running;
      server.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const w = world(local);
    const iris = await account("iris"),
      owner = await account("owner");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    await w.grant(owner, "owner");
    await w.grant(owner, "participant");
    await w.grant(iris, "participant");
    const { room } = await w.rooms.create(owner.did, { name: "Existing room" });
    await w.spaces.putMembers(
      await w.atproto.restore("owner", owner.did),
      room,
      [{ did: iris.did, read: true, write: true }],
    );
    await w.rooms.send(owner.did, room, {
      messageId: "first",
      text: "already seen",
    });
    const { resumeCursor } = await w.rooms.history(iris.did, room, {
      cursor: "",
    });
    await w.rooms.send(owner.did, room, {
      messageId: "second",
      text: "private text",
    });
    const events = createEvents({
      rooms: w.rooms,
      origin,
      secret: Buffer.alloc(32, 1),
      resolveHandle: async () => iris.handle,
    });
    server.on(
      "request",
      createApp({
        ...w,
        events,
        origin,
        iris: { did: iris.did, publicKey, pds },
      }),
    );
    const send = async (url, init) => {
      const target = new URL(url);
      assert.equal(target.origin, origin);
      return fetch(local + target.pathname + target.search, init);
    };

    const out = join(directory, "out");
    mkdirSync(out);
    chownSync(out, process.getuid(), process.getgid());
    chmodSync(out, 0o750);
    const pinFile = join(directory, "pins.json");
    writeFileSync(
      pinFile,
      JSON.stringify({
        actor: iris.did,
        peer: owner.did,
        room,
        initialCursor: resumeCursor,
        hostKey: publicKey
          .export({ type: "spki", format: "der" })
          .toString("base64url"),
        enabled: true,
        receiptGid: process.getgid(),
        expires: Date.now() + 60000,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(directory, "host.pem"),
      privateKey.export({ format: "pem", type: "pkcs8" }),
      { mode: 0o600 },
    );
    const socket = new EventEmitter();
    const frame = Promise.withResolvers();
    socket.write = (text) => frame.resolve(JSON.parse(text));
    socket.end = () => {};
    const reports = [];
    let link, access;
    running = operate({
      home: directory,
      out,
      socket,
      signal: stop.signal,
      report: (v) => reports.push(v),
      async phoneFactory(opts) {
        const phone = await irisPhone({
          ...opts,
          send: async (url, init) => {
            const response = await send(url, init);
            if (new URL(url).pathname.endsWith("/collect"))
              access = (await response.clone().json()).access_token;
            return response;
          },
        });
        link = phone.link;
        return phone;
      },
    });
    const { challenge } = await Promise.race([
      frame.promise,
      running.then(() => {
        throw Error("operator stopped");
      }),
    ]);
    const id = new URL(link).hash.slice(1);
    const start = await fetch(local + "/oauth/iris/open", {
      method: "POST",
      headers: { Origin: origin },
      body: new URLSearchParams({ id }),
      redirect: "manual",
    });
    const back = await approve(
      start.headers.get("location"),
      { identifier: iris.handle, password: iris.password },
      local,
    );
    const done = await fetch(back, {
      headers: { Cookie: start.headers.get("set-cookie").split(";")[0] },
      redirect: "manual",
    });
    assert.match(await done.text(), /Iris approved/);
    socket.emit("data", Buffer.from(challenge + "\n"));
    async function receipts(n) {
      for (let i = 0; i < 150; i++) {
        const files = readdirSync(out).filter((x) => x.endsWith(".json"));
        if (files.length === n) {
          for (const f of files)
            assert.deepEqual(JSON.parse(readFileSync(join(out, f))), {
              receipt: f.slice(0, -5),
            });
          return;
        }
        await delay(30);
      }
      assert.fail("Missing receipt");
    }
    await receipts(1);
    await w.rooms.send(owner.did, room, {
      messageId: "third",
      text: "another private message",
    });
    events.changed(room, { change: "message" });
    await receipts(2);
    writeFileSync(pinFile, "{}");
    await running;
    assert.ok(reports.includes("revoke-request-accepted"));
    const rejected = await fetch(local + "/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer " + access },
    });
    assert.equal(rejected.status, 401);
  },
);
