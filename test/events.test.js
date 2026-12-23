import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { streamEvents, createEvents } from "../src/events.js";
import { RoomError } from "../src/rooms.js";

const OWNER = "did:plc:owner";
const AGENT = "did:plc:agent";
const BOB = "did:plc:bob";
const ROOM = `at:space/${OWNER}/chat.atagents.roomSpace/a`;
const OTHER = `at:space/${OWNER}/chat.atagents.roomSpace/b`;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

// A fake room: history(cursor) returns what was written after the cursor.
function setup({ members = [OWNER, AGENT, BOB], ...options } = {}) {
  const log = [];
  const calls = [];
  const state = { members: new Set(members), fail: undefined };
  const rooms = {
    async history(actor, room, { cursor }) {
      calls.push([actor, room, cursor]);
      if (state.fail) throw state.fail;
      if (!state.members.has(actor))
        throw new RoomError("NotMember", "not a member");
      const from = cursor ? Number(cursor) : 0;
      return {
        room,
        messages: cursor === "" ? log : log.slice(from),
        resumeCursor: String(log.length),
      };
    },
  };
  const events = createEvents({
    rooms,
    origin: "https://atagents.chat",
    secret: Buffer.alloc(32, 7),
    resolveHandle: async (did) => (did === AGENT ? "Agent.test" : undefined),
    coalesceMs: 1,
    ...options,
  });
  const write = (authorDid, text) =>
    log.push({ authorDid, messageId: "m" + log.length, text });
  return { events, rooms, calls, state, write, log };
}

function client(events, actor, extra = {}) {
  const got = [];
  const c = {
    got,
    closed: false,
    full: false,
    send: (event, data, id) => {
      got.push({ event, data, id });
      return !c.full;
    },
    close: () => (c.closed = true),
  };
  c.ready = events.subscribe({
    actor,
    room: ROOM,
    send: c.send,
    close: c.close,
    ...extra,
  });
  c.of = (name) => got.filter((e) => e.event === name);
  return c;
}

const token = (events, room = ROOM) => events.registration(room)?.token;

test("a subscriber gets ready, then each new message once, without polling", async () => {
  const { events, calls, write } = setup();
  const c = client(events, OWNER);
  await c.ready;
  assert.deepEqual(c.of("ready")[0].data, { room: ROOM, resumeCursor: "0" });
  const before = calls.length;
  await tick(30);
  assert.equal(calls.length, before, "no reads without a notification");
  write(BOB, "hi");
  assert.ok(
    events.update({
      space: ROOM,
      token: token(events),
      update: { $type: "x" },
    }),
  );
  await tick(20);
  assert.deepEqual(
    c.of("messages").map((e) => [e.id, e.data.messages.map((m) => m.text)]),
    [["1", ["hi"]]],
  );
});

test("notifications are coalesced per room into one read per subscriber", async () => {
  const { events, calls, write } = setup({ coalesceMs: 15 });
  const c = client(events, OWNER);
  await c.ready;
  const before = calls.length;
  write(BOB, "a");
  write(BOB, "b");
  for (let i = 0; i < 5; i++)
    events.update({ space: ROOM, token: token(events), update: {} });
  await tick(40);
  assert.equal(calls.length - before, 1);
  assert.equal(c.of("messages")[0].data.messages.length, 2);
});

test("a cursor gives exactly one catch-up, then ready", async () => {
  const { events, write, calls } = setup();
  write(BOB, "missed");
  const c = client(events, OWNER, { cursor: "0" });
  await c.ready;
  assert.deepEqual(
    c.got.map((e) => e.event),
    ["messages", "ready"],
  );
  assert.equal(calls.length, 1);
});

test("this server's own sends push to the room", async () => {
  const { events, write } = setup();
  const c = client(events, OWNER);
  await c.ready;
  write(AGENT, "from chat");
  events.changed(ROOM, { change: "message", did: AGENT });
  await tick(20);
  assert.equal(c.of("messages").length, 1);
});

test("the notify token is bound to one room and checked in constant form", async () => {
  const { events } = setup();
  assert.equal(
    events.registration(ROOM),
    undefined,
    "no subscribers, no registration",
  );
  const c = client(events, OWNER);
  await c.ready;
  const reg = events.registration(ROOM);
  assert.equal(reg.endpoint, "https://atagents.chat");
  assert.ok(reg.token.length <= 512);
  assert.equal(
    events.confirm({ space: ROOM, token: reg.token, challenge: "c1" }),
    "c1",
  );
  // The pre-beta at:// form of the same room is the same room.
  const legacy = `at://${OWNER}/space/chat.atagents.roomSpace/a`;
  assert.equal(
    events.confirm({ space: legacy, token: reg.token, challenge: "c" }),
    "c",
  );
  assert.ok(
    !events.confirm({ space: OTHER, token: reg.token, challenge: "c" }),
  );
  assert.ok(
    !events.confirm({ space: ROOM, token: reg.token + "x", challenge: "c" }),
  );
  assert.ok(!events.confirm({ space: ROOM, token: undefined, challenge: "c" }));
  assert.ok(
    !events.confirm({ space: "nope", token: reg.token, challenge: "c" }),
  );
  assert.ok(!events.update({ space: OTHER, token: reg.token, update: {} }));
  assert.ok(!events.update({ space: ROOM, token: reg.token }));
});

test("every delivery is a fresh read as the subscriber; a removed member gets only access-lost", async () => {
  const { events, state, write, calls } = setup();
  const owner = client(events, OWNER);
  const bob = client(events, BOB);
  await Promise.all([owner.ready, bob.ready]);
  state.members.delete(BOB);
  write(OWNER, "secret");
  events.update({ space: ROOM, token: token(events), update: {} });
  await tick(20);
  assert.deepEqual(bob.of("messages"), []);
  assert.deepEqual(bob.of("access-lost")[0].data, {
    room: ROOM,
    reason: "not-member",
  });
  assert.ok(bob.closed);
  assert.equal(owner.of("messages").length, 1);
  assert.ok(calls.some(([actor, , cursor]) => actor === BOB && cursor === "0"));
});

test("membership changes: invite details to the owner only, removal closes the member", async () => {
  const { events } = setup();
  const owner = client(events, OWNER);
  const agent = client(events, AGENT, { agent: true });
  const bob = client(events, BOB);
  await Promise.all([owner.ready, agent.ready, bob.ready]);
  events.changed(ROOM, { change: "invited", did: "did:plc:new", invite: "i1" });
  await tick(20);
  assert.deepEqual(owner.of("members")[0].data, {
    room: ROOM,
    change: "invited",
    did: "did:plc:new",
    invite: "i1",
  });
  assert.deepEqual(agent.of("members"), []);
  assert.deepEqual(bob.of("members"), []);
  events.changed(ROOM, {
    change: "accepted",
    did: "did:plc:new",
    invite: "i1",
  });
  await tick(20);
  assert.equal(bob.of("members")[0].data.invite, undefined);
  events.changed(ROOM, { change: "removed", did: BOB });
  assert.deepEqual(bob.got.slice(-1)[0], {
    event: "access-lost",
    data: { room: ROOM, reason: "removed" },
    id: undefined,
  });
  assert.ok(bob.closed);
  await tick(20);
  assert.equal(owner.of("members").at(-1).data.change, "removed");
});

test("agents get mentions by default, everything with all, content-free hints with hints", async () => {
  const { events, write } = setup();
  const plain = client(events, AGENT, { agent: true });
  const hinted = client(events, AGENT, { agent: true, hints: true });
  const all = client(events, AGENT, { agent: true, all: true });
  await Promise.all([plain.ready, hinted.ready, all.ready]);
  write(BOB, "chatter");
  write(AGENT, "my own");
  events.update({ space: ROOM, token: token(events), update: {} });
  await tick(20);
  assert.deepEqual(plain.of("messages"), []);
  assert.deepEqual(plain.of("pending"), []);
  assert.deepEqual(hinted.of("pending")[0], {
    event: "pending",
    data: { room: ROOM, count: 1, resumeCursor: "2" },
    id: "2",
  });
  assert.ok(!JSON.stringify(hinted.of("pending")).includes("chatter"));
  assert.equal(all.of("messages")[0].data.messages.length, 2);
  write(BOB, "hey @agent.test");
  events.update({ space: ROOM, token: token(events), update: {} });
  await tick(20);
  assert.deepEqual(
    plain.of("messages")[0].data.messages.map((m) => m.text),
    ["hey @agent.test"],
  );
});

test("rate limits and reconnects pause and close; outages pause and keep the stream", async () => {
  const { events, state } = setup();
  const c = client(events, OWNER);
  await c.ready;
  state.fail = new RoomError("Unavailable", "down");
  events.changed(ROOM, { change: "message" });
  await tick(20);
  assert.equal(c.of("paused")[0].data.code, "Unavailable");
  assert.ok(!c.closed);
  state.fail = Object.assign(new RoomError("RateLimited", "slow"), {
    retryAfter: 60,
  });
  events.changed(ROOM, { change: "message" });
  await tick(20);
  assert.deepEqual(c.of("paused")[1].data, {
    room: ROOM,
    code: "RateLimited",
    retryAfter: 60,
  });
  assert.ok(c.closed);
  assert.equal(events.size(), 0);
});

test("stream limits per actor and per room", async () => {
  const { events } = setup({ limits: { perActor: 3, perActorRoom: 2 } });
  await client(events, OWNER).ready;
  await client(events, OWNER).ready;
  await assert.rejects(client(events, OWNER).ready, { code: "TooManyStreams" });
  await client(events, OWNER, { room: OTHER }).ready;
  await assert.rejects(client(events, OWNER, { room: OTHER }).ready, {
    code: "TooManyStreams",
  });
  await client(events, BOB).ready;
});

test("a slow client is closed instead of buffering", async () => {
  const { events, write } = setup();
  const c = client(events, OWNER);
  await c.ready;
  c.full = true;
  write(BOB, "x");
  events.changed(ROOM, { change: "message" });
  await tick(20);
  assert.equal(c.of("paused").at(-1).data.code, "SlowClient");
  assert.ok(c.closed);
});

test("the registration is renewed before the credential lapses, only while subscribed", async () => {
  const { events, calls } = setup({ renewMs: 15 });
  const c = client(events, OWNER);
  await c.ready;
  await tick(40);
  assert.ok(calls.length >= 2, "renewed by a fresh admission");
});

test("unsubscribing stops reads and the registration", async () => {
  const { events, calls } = setup({ renewMs: 10 });
  const unsubscribe = await events.subscribe({
    actor: OWNER,
    room: ROOM,
    send: () => true,
    close: () => {},
  });
  unsubscribe();
  assert.equal(events.registration(ROOM), undefined);
  const n = calls.length;
  await tick(30);
  assert.equal(calls.length, n);
});

test("membership news goes only to subscribers a fresh read still admits", async () => {
  const { events, state } = setup();
  const owner = client(events, OWNER);
  const bob = client(events, BOB);
  await Promise.all([owner.ready, bob.ready]);
  // Removed somewhere else: this server never heard about it.
  state.members.delete(BOB);
  events.changed(ROOM, { change: "accepted", did: "did:plc:new" });
  await tick(20);
  assert.deepEqual(bob.of("members"), []);
  assert.equal(bob.of("access-lost").length, 1);
  assert.equal(owner.of("members").length, 1);
});

test("concurrent subscriptions can't get past the limits", async () => {
  const { events } = setup({ limits: { perActor: 2, perActorRoom: 2 } });
  const tries = Array.from(
    { length: 5 },
    () => client(events, AGENT, { agent: true }).ready,
  );
  const results = await Promise.allSettled(tries);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  assert.equal(events.size(), 2);
});

test("hints never include message bodies, even for direct mentions", async () => {
  const { events, write } = setup();
  const c = client(events, AGENT, { agent: true, hints: true });
  await c.ready;
  write(BOB, "chatter");
  write(BOB, "hi @agent.test");
  events.changed(ROOM, { change: "message" });
  await tick(20);
  assert.deepEqual(c.of("messages"), []);
  assert.equal(c.of("pending")[0].data.count, 2);
});

test("a client that leaves during setup stops counting right away", async () => {
  let release;
  const { events, rooms } = setup({ limits: { perActor: 1, perActorRoom: 1 } });
  const real = rooms.history;
  rooms.history = (...args) =>
    new Promise((r) => (release = () => r(real(...args))));
  let remove;
  const pending = events.subscribe({
    actor: OWNER,
    room: ROOM,
    send: () => true,
    close: () => {},
    onSubscribed: (fn) => (remove = fn),
  });
  remove();
  assert.equal(events.size(), 0);
  release();
  await pending;
  assert.equal(events.size(), 0);
});

test("a revoked connection stops delivery even when room membership survives", async () => {
  const { events, write } = setup();
  let valid = true;
  const c = client(events, AGENT, {
    agent: true,
    hints: true,
    all: true,
    authorized: async () => valid,
  });
  await c.ready;
  valid = false;
  write(BOB, "new after disconnect");
  events.changed(ROOM, { change: "message" });
  await tick(25);
  assert.equal(c.closed, true);
  assert.deepEqual(c.of("pending"), []);
  assert.deepEqual(c.of("messages"), []);
  assert.equal(c.of("paused")[0].data.code, "ReconnectRequired");
});

test("logout closes just that idle connection without another history read", async () => {
  const { events, calls } = setup();
  const a = client(events, AGENT, { agent: true, connection: "mcp:a" });
  const b = client(events, AGENT, { agent: true, connection: "mcp:b" });
  const c = client(events, AGENT, { connection: "browser:c" });
  await Promise.all([a.ready, b.ready, c.ready]);
  const before = calls.length;
  events.disconnect("mcp:a");
  assert.equal(a.closed, true);
  assert.equal(b.closed, false);
  assert.equal(c.closed, false);
  events.disconnect("browser:c");
  assert.equal(c.of("paused")[0].data.code, "SessionExpired");
  assert.equal(events.size(), 1);
  assert.equal(calls.length, before);
});

for (const failure of ["token", "membership", "lookup"]) {
  test(
    "identifier stream rechecks each hint and stops on " + failure + " loss",
    async () => {
      const hints = [];
      let live = true,
        checks = 0;
      const { promise, resolve } = Promise.withResolvers();
      const events = createEvents({
        coalesceMs: 1,
        rooms: {
          async history(actor, room) {
            return {
              room,
              resumeCursor: "private",
              messages: ["one", "two"].map((messageId) => ({
                authorDid: BOB,
                cid: "bafy" + "a".repeat(55),
                messageId,
                text: "private",
              })),
            };
          },
          async checkEventMember() {
            checks++;
            if (checks === 2 && failure === "membership")
              throw new RoomError("NotMember", "private");
          },
        },
      });
      const remove = await events.subscribe({
        actor: AGENT,
        room: ROOM,
        agent: true,
        identifiersOnly: true,
        async authorized() {
          if (!live && failure === "lookup") throw Error("private");
          return live || failure === "membership";
        },
        send(event, data, id) {
          assert.equal(id, undefined);
          assert.ok(!JSON.stringify(data).includes("private"));
          if (event === "new-message") {
            hints.push(data.rkey);
            live = false;
          }
        },
        close: resolve,
      });
      events.changed(ROOM, { change: "message" });
      try {
        await Promise.race([promise, tick(500)]);
        assert.deepEqual(hints, ["one"]);
        assert.equal(events.size(), 0);
        assert.equal(checks, 2);
      } finally {
        remove();
      }
    },
  );
}

test("a room alert leaves the same agent's other room mentions-only", async (t) => {
  const { events, rooms, log } = setup();
  rooms.checkEventMember = async () => {};
  const alerts = client(events, AGENT, {
    agent: true,
    identifiersOnly: true,
    authorized: async () => true,
  });
  const ordinary = client(events, AGENT, { agent: true, room: OTHER });
  t.after(await alerts.ready);
  t.after(await ordinary.ready);
  // The fixture offers the same two records to both subscriptions.
  for (const [messageId, text] of [
    ["one", "general"],
    ["two", "hello @agent.test"],
  ]) {
    log.push({ authorDid: BOB, messageId, text, cid: "bafy" + "a".repeat(55) });
  }
  for (const room of [ROOM, OTHER]) events.changed(room, { change: "message" });
  await tick();
  assert.deepEqual(
    alerts.of("new-message").map(({ data }) => data.rkey),
    ["one", "two"],
  );
  assert.equal(ordinary.of("new-message").length, 0);
  assert.deepEqual(
    ordinary
      .of("messages")
      .map(({ data }) => [data.room, data.messages.map((m) => m.messageId)]),
    [[OTHER, ["two"]]],
  );
});

function wire(
  t,
  events,
  { authorized = async () => true, pressure = () => false } = {},
) {
  const chunks = [],
    logs = [];
  t.mock.method(console, "warn", (...args) => logs.push(args));
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(chunk) {
      chunks.push(chunk);
      return !pressure(chunk);
    },
    end() {
      res.emit("close");
    },
  });
  t.after(() => res.emit("close"));
  const ready = streamEvents(events, { query: { room: ROOM } }, res, {
    actor: AGENT,
    agent: true,
    identifiersOnly: true,
    authorized,
    connection: "secret",
  });
  return { ready, chunks, res, logs };
}

for (const revoked of [false, true])
  test(
    "drain waits without replay and checks membership again, revoked=" +
      revoked,
    async (t) => {
      const { events, rooms, log } = setup();
      let admitted = true;
      rooms.checkEventMember = async () => {
        if (!admitted) throw Error("secret");
      };
      const { promise, resolve } = Promise.withResolvers();
      const { ready, res, chunks, logs } = wire(t, events, {
        pressure(chunk) {
          if (!chunk.includes('"rkey":"one"')) return false;
          resolve();
          return true;
        },
      });
      await ready;
      for (const messageId of ["one", "two"])
        log.push({ messageId, authorDid: BOB, cid: "bafy" + "a".repeat(55) });
      events.changed(ROOM, { change: "message" });
      await Promise.race([promise, tick(500)]);
      const hints = () =>
        chunks.filter((x) => x.startsWith("event: new-message"));
      assert.equal(hints().length, 1);
      assert.equal(res.listenerCount("drain"), 1);
      admitted = !revoked;
      res.emit("drain");
      await tick();
      assert.equal(res.listenerCount("drain"), 0);
      assert.equal(hints().length, revoked ? 1 : 2);
      if (revoked) {
        assert.equal(
          chunks.at(-1),
          'event: paused\ndata: {"code":"MEMBERSHIP"}\n\n',
        );
        assert.deepEqual(logs, [["event-stream paused MEMBERSHIP"]]);
      } else {
        assert.match(hints()[1], /"two"/);
        assert.deepEqual(logs, []);
      }
    },
  );

for (const code of [
  "SUBSCRIBE",
  "HISTORY",
  "DELIVERY_AUTH",
  "HISTORY_AUTH",
  "WATERMARK",
  "OTHER",
  "DISCONNECTED",
])
  test("one sanitized pause " + code, async (t) => {
    const { rooms, events } = setup();
    if (code === "SUBSCRIBE")
      events.subscribe = async () => {
        throw Error("secret");
      };
    if (code === "OTHER")
      events.subscribe = async ({ send }) => {
        send("paused", { code: "secret" });
        return () => {};
      };
    if (code === "HISTORY")
      rooms.history = async () => {
        throw Error("secret");
      };
    if (code === "WATERMARK") rooms.history = async () => ({ room: "secret" });
    let calls = 0;
    const { ready, chunks, logs } = wire(t, events, {
      authorized: async () =>
        ++calls !==
        (code === "DELIVERY_AUTH" ? 1 : code === "HISTORY_AUTH" ? 2 : 0),
    });
    await ready;
    events.disconnect("secret");
    assert.deepEqual(logs, [["event-stream paused " + code]]);
    assert.equal(
      chunks.at(-1),
      "event: paused\ndata: " + JSON.stringify({ code }) + "\n\n",
    );
    assert.equal(events.size(), 0);
  });

for (const code of ["SlowClient", "KEEPALIVE_AUTH"])
  test("bounded pressure and idle revoke: " + code, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const { events } = setup();
    let ok = true;
    const { ready, chunks, logs, res } = wire(t, events, {
      authorized: async () => ok,
      pressure: (c) => code === "SlowClient" && c.includes("event: ready"),
    });
    await ready;
    ok = false;
    t.mock.timers.tick(25000);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(logs, [["event-stream paused " + code]]);
    assert.equal(
      chunks.at(-1),
      "event: paused\ndata: " + JSON.stringify({ code }) + "\n\n",
    );
    assert.equal(res.listenerCount("drain"), 0);
    assert.equal(events.size(), 0);
  });

test("shutting down ends every stream, and new ones, without saying paused", async () => {
  const { events } = setup();
  const sent = [];
  let closed = 0;
  const subscribe = (room) =>
    events.subscribe({
      actor: OWNER,
      room,
      connection: "c",
      send: (event) => sent.push(event),
      close: () => closed++,
    });
  await subscribe(ROOM);
  await subscribe(OTHER);
  assert.deepEqual(sent, ["ready", "ready"]);
  events.shutdown();
  assert.equal(closed, 2);
  assert.equal(events.size(), 0);
  await subscribe(ROOM);
  assert.equal(closed, 3);
  assert.equal(events.size(), 0);
  assert.deepEqual(sent, ["ready", "ready"]);
});
