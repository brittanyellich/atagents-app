import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../src/app.js";
import { createEvents } from "../../src/events.js";
import { createRooms } from "../../src/rooms.js";
import { account, world, PDS } from "./pds.mjs";

test(
  "a write outside Chat arrives through the PDS notification callback",
  { skip: !PDS, timeout: 20000 },
  async (t) => {
    const server = createServer();
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const origin = "http://127.0.0.1:" + server.address().port;
    const w = world(origin);
    const alice = await account("reader"),
      bob = await account("writer");
    await w.grant(alice, "owner");
    for (const actor of [alice, bob]) await w.grant(actor, "participant");
    const { room } = await w.rooms.create(alice.did, { name: "Notify" });
    await w.spaces.putMembers(
      await w.atproto.restore("owner", alice.did),
      room,
      [{ did: bob.did, read: true, write: true }],
    );
    const rooms = createRooms({
      ...w,
      grants: w.atproto,
      resolve: w.atproto.resolve,
      notify: (r) => events.registration(r),
    });
    const events = createEvents({
      rooms,
      origin,
      secret: "kit",
      coalesceMs: 50,
    });
    server.on("request", createApp({ ...w, origin, rooms, events }));
    const delivered = Promise.withResolvers();
    const stop = await events.subscribe({
      room,
      actor: alice.did,
      send(event, data) {
        if (event === "messages") delivered.resolve(data.messages);
        if (event === "paused" || event === "access-lost")
          delivered.reject(Error(event + " " + data.code));
        return true;
      },
      close() {},
    });
    t.after(stop);
    // w.rooms is a separate client with no local event hooks.
    await w.rooms.send(bob.did, room, {
      messageId: "outside",
      text: "external update",
    });
    const timeout = setTimeout(
      () => delivered.reject(Error("No PDS callback")),
      8000,
    );
    t.after(() => clearTimeout(timeout));
    assert.deepEqual(
      (await delivered.promise).map((m) => m.text),
      ["external update"],
    );
  },
);
