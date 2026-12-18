import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { chatSource } from "../scripts/chat-notification-source.mjs";
import { mailbox } from "../scripts/room-notifications.mjs";

const actor = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const rooms = ["a", "b"].map(
  (k) => "at:space/" + actor + "/chat.atagents.roomSpace/" + k,
);
function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "chat-source-"));
  const streams = new Map(),
    stopped = [],
    events = [];
  const source = chatSource({
    actor,
    rooms,
    directory,
    canRead: async () => true,
    getSession: async () => ({ did: actor, token: "fixture" }),
    onUnavailable: (room) => stopped.push(room),
    async stream(s) {
      await s.getToken();
      streams.set(s.room, s);
      await new Promise((resolve) =>
        s.signal.addEventListener("abort", resolve, { once: true }),
      );
    },
    ...options,
  });
  const controller = new AbortController();
  function start() {
    source.subscribe({
      signal: controller.signal,
      onChange: (event) => events.push(event),
    });
  }
  function change(room, cursor) {
    streams
      .get(room)
      .box.receive("pending", { room, resumeCursor: cursor, text: "secret" });
  }
  return {
    source,
    streams,
    stopped,
    controller,
    start,
    events,
    change,
    directory,
  };
}

test("coalesces duplicate cursors, checks current notices and isolates rooms", async () => {
  const f = fixture();
  f.start();
  await tick();
  const [a, b] = rooms;
  f.change(a, "1");
  f.change(a, "1");
  f.change(b, "1");
  assert.equal(f.events.length, 2);
  assert.deepEqual(Object.keys(f.events[0]), ["id"]);
  assert.equal(await f.source.authorize(f.events[0]), true);
  assert.deepEqual(await f.source.read(), { pending: true });
  f.change(a, "2");
  assert.equal(await f.source.authorize(f.events[0]), false);
  assert.equal(await f.source.authorize(f.events[1]), true);
  f.controller.abort();
  f.change(b, "2");
  assert.equal(f.events.length, 3);
  assert.deepEqual(await f.source.read(), { pending: false });
});

test("revocation closes only the affected stream and suppresses queued notices", async () => {
  const denied = new Set();
  const f = fixture({ canRead: (_, room) => !denied.has(room) });
  f.start();
  await tick();
  f.change(rooms[0], "1");
  denied.add(rooms[0]);
  assert.equal(await f.source.authorize(f.events[0]), false);
  assert.equal(f.streams.get(rooms[0]).signal.aborted, true);
  assert.equal(f.streams.get(rooms[1]).signal.aborted, false);
  assert.deepEqual(await f.source.read(), { pending: false });
  f.controller.abort();
});

test("reject wrong identity before opening any authenticated stream", async () => {
  const f = fixture({ getSession: () => ({ did: "other", token: "fixture" }) });
  f.start();
  await tick();
  assert.equal(f.streams.size, 0);
  assert.deepEqual(f.stopped, rooms);
  f.controller.abort();
});

test("pending survives restart until the host acknowledges it", async () => {
  const f = fixture();
  f.start();
  await tick();
  f.change(rooms[0], "1");
  f.controller.abort();
  const g = fixture({ directory: f.directory });
  g.start();
  await tick();
  g.streams.get(rooms[0]).onReady();
  assert.deepEqual(g.events, f.events);
  mailbox(f.directory, actor, rooms[0]).acknowledge(g.events[0].id);
  assert.deepEqual(await g.source.read(), { pending: false });
  g.controller.abort();
});

test("abort during authorization suppresses the pending hint", async () => {
  let wait;
  const f = fixture({ canRead: () => wait ?? true });
  f.start();
  await tick();
  f.change(rooms[0], "1");
  let finish;
  wait = new Promise((resolve) => {
    finish = resolve;
  });
  const result = f.source.authorize(f.events[0]);
  f.controller.abort();
  finish(true);
  assert.equal(await result, false);
});

test(
  "real atagent bridge only emits a resource invalidation",
  { skip: !process.env.ATAGENT_BRIDGE_TEST_MODULE },
  async () => {
    const { createNotifications } = await import(
      process.env.ATAGENT_BRIDGE_TEST_MODULE
    );
    const f = fixture(),
      sent = [];
    const bridge = createNotifications(f.source, (message) =>
      sent.push(message),
    );
    const uri = "atagent://notifications";
    await bridge.respond("resources/subscribe", { uri }, false, 1, (x) => x);
    await tick();
    f.change(rooms[0], "1");
    f.change(rooms[0], "1");
    await tick();
    assert.deepEqual(sent, [
      {
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri },
      },
    ]);
    bridge.stop();
    f.change(rooms[0], "2");
    await tick();
    assert.equal(sent.length, 1);
  },
);

test(
  "loopback Chat SSE delivers a pending hint and closes on unsubscribe",
  { timeout: 5000 },
  async (t) => {
    const { createServer } = await import("node:http");
    const { once } = await import("node:events");
    const { listen } = await import("../scripts/room-notifications.mjs");
    const room = rooms[0];
    const closed = Promise.withResolvers(),
      hint = Promise.withResolvers();
    const server = createServer((req, res) => {
      const url = new URL(req.url, "http://localhost");
      if (
        url.pathname !== "/mcp/events" ||
        url.searchParams.get("room") !== room ||
        url.searchParams.get("hints") !== "1" ||
        req.headers.authorization !== "Bearer fixture"
      ) {
        res.writeHead(403).end();
        return;
      }
      res.on("close", closed.resolve);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of ["ready", "pending", "pending"]) {
        res.write(
          "event: " +
            event +
            "\ndata: " +
            JSON.stringify({ room, resumeCursor: event }) +
            "\n\n",
        );
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const f = fixture({
      rooms: [room],
      stream: (options) =>
        listen({
          ...options,
          origin: "http://127.0.0.1:" + server.address().port,
        }),
    });
    const { chatWake } = await import("../scripts/chat-wake.mjs");
    const processed = [];
    const host = chatWake({
      actor,
      rooms: [room],
      directory: f.directory,
      signal: f.controller.signal,
      canRead: () => true,
      async processRoom(binding) {
        processed.push([binding.actor, binding.room]);
        return true;
      },
    });
    const sent = [];
    if (process.env.ATAGENT_BRIDGE_TEST_MODULE) {
      const { createNotifications } = await import(
        process.env.ATAGENT_BRIDGE_TEST_MODULE
      );
      const bridge = createNotifications(f.source, (msg) => {
        sent.push(msg);
        host.notify(msg).then(hint.resolve, hint.reject);
      });
      t.after(() => bridge.stop());
      await bridge.respond(
        "resources/subscribe",
        { uri: "atagent://notifications" },
        false,
        1,
        (x) => x,
      );
      assert.equal(await hint.promise, true);
      assert.deepEqual(processed, [[actor, room]]);
      assert.equal(mailbox(f.directory, actor, room).pending(), undefined);
      assert.deepEqual(sent, [
        {
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri: "atagent://notifications" },
        },
      ]);
      bridge.stop();
    } else {
      t.after(() => f.controller.abort());
      f.source.subscribe({
        signal: f.controller.signal,
        onChange: (event) => {
          sent.push(event);
          hint.resolve();
        },
      });
      await hint.promise;
      assert.equal(await f.source.authorize(sent[0]), true);
      f.controller.abort();
    }
    await closed.promise;
    assert.equal(sent.length, 1);
  },
);
