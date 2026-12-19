// Requires the phone adapter and server from #42 plus a disposable local PDS.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { irisInbox } from "../../scripts/iris-inbox.mjs";

const root =
  process.env.IRIS_TEST_CHECKOUT ?? new URL("../../", import.meta.url).pathname;
const pds = process.env.ATAGENTS_PDS;
test(
  "the phone adapter supplies one private receipt then stops on PDS revocation",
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
    let host;
    t.after(async () => {
      stop.abort();
      await host?.close();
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
    const receipts = [],
      ended = Promise.withResolvers();
    let id;
    host = await irisInbox({
      actor: iris.did,
      peer: owner.did,
      room,
      directory,
      initialCursor: resumeCursor,
      privateKey,
      hostKey: publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
      irisPhone: (opts) => irisPhone({ ...opts, send }),
      async confirmInPrivatePaseo(link) {
        id = new URL(link).hash.slice(1);
        const start = await fetch(local + "/oauth/iris/open", {
          method: "POST",
          headers: { Origin: origin },
          body: new URLSearchParams({ id }),
          redirect: "manual",
        });
        assert.equal(start.status, 303);
        const back = await approve(
          start.headers.get("location"),
          { identifier: iris.handle, password: iris.password },
          local,
        );
        const done = await fetch(back, {
          headers: { Cookie: start.headers.get("set-cookie").split(";")[0] },
          redirect: "manual",
        });
        return done.status === 200;
      },
      authorize: (ref) =>
        ref.actor === iris.did && ref.peer === owner.did && ref.room === room,
      record: (ref) => {
        receipts.push(ref);
        return true;
      },
      onEnded: ended.resolve,
      signal: stop.signal,
    });
    assert.equal((await host.run()).recorded, 1);
    assert.equal(receipts[0].event, "second");
    assert.equal(JSON.stringify(receipts).includes("private text"), false);
    await (await w.atproto.restore("iris:" + id, iris.did)).signOut();
    events.changed(room, { change: "message" });
    await ended.promise;
    assert.throws(() => host.run(), /unavailable/);
  },
);
