import assert from "node:assert/strict";
import { test } from "node:test";
import { NodeOAuthClient } from "@atproto/oauth-client-node";
import { EMOJI } from "../public/emoji.js";
import { PER_MESSAGE, reactionModel } from "../public/reactions.js";
import {
  createApp,
  REACTIONS_PER_HOUR,
  REACTIONS_PER_MINUTE,
} from "../src/app.js";
import { createEvents } from "../src/events.js";
import { createMcpServer } from "../src/mcp.js";
import { clientMetadata, createAtproto } from "../src/oauth.js";
import {
  isEmoji,
  messageUri,
  reactionKey,
  reactionRecord,
  readReaction,
} from "../src/reaction-record.js";
import { createReactions, reactionStage } from "../src/reactions.js";
import { createRooms } from "../src/rooms.js";
import {
  exactScopes,
  MESSAGE,
  PARTICIPANT,
  REACTION,
  REACTIONS,
} from "../src/scopes.js";
import { createSpaces } from "../src/spaces.js";
import { expiringStore } from "../src/store.js";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fakePds } from "./e2e/fakes.mjs";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

// A room on the fake PDS: alice owns it, bob is a member, eve is not.
async function setup({ max } = {}) {
  const pds = fakePds("http://127.0.0.1");
  const [alice, bob, eve] = ["alice.test", "bob.test", "eve.test"].map(
    pds.addAccount,
  );
  const restored = [];
  const denied = new Set(); // purpose|did without a session
  const grants = {
    async restore(purpose, did) {
      restored.push(purpose);
      if (denied.has(purpose + "|" + did)) throw new Error("no session");
      return { did, purpose };
    },
  };
  const calls = [];
  const spaces = Object.fromEntries(
    Object.entries(pds.spaces).map(([name, fn]) => [
      name,
      async (...args) => {
        calls.push([name, ...args]);
        return fn(...args);
      },
    ]),
  );
  let events;
  const changed = (...args) => events?.changed(...args);
  const rooms = createRooms({
    grants,
    spaces,
    store: (_name, ttl) => expiringStore(ttl),
    resolve: pds.atproto.resolve,
    changed,
  });
  events = createEvents({
    rooms,
    origin: "http://127.0.0.1",
    secret: "test-only",
    coalesceMs: 5,
    limits: { perActor: 10, perActorRoom: 10 },
  });
  const reactions = createReactions({ grants, rooms, spaces, changed, max });
  const { room } = await rooms.create(alice, { name: "Launch" });
  await spaces.putMembers({ did: alice }, room, [{ did: bob }]);
  const { cid } = await rooms.send(alice, room, {
    messageId: "m1",
    text: "hi",
  });
  calls.length = 0;
  restored.length = 0;
  const on = { author: alice, messageId: "m1", emoji: "👍", on: true };
  // Any client can write any record to its own account.
  const raw = (did, rkey, value) =>
    pds.spaces.putRecord.call(null, { did }, room, REACTION, rkey, value);
  const count = (name) => calls.filter(([n]) => n === name).length;
  return {
    ...{ pds, alice, bob, eve, grants, denied, restored, calls, spaces },
    ...{ rooms, events, reactions, room, cid, on, raw, count },
  };
}

test("only one well-formed emoji is accepted, and all of the picker's are", () => {
  for (const { emoji } of EMOJI) assert.ok(isEmoji(emoji), emoji);
  assert.ok(isEmoji("👩🏽‍🚀"));
  assert.ok(isEmoji("🏴󠁧󠁢󠁥󠁮󠁧󠁿"));
  for (const bad of [
    "",
    "a",
    "1",
    "👍👍",
    "👍 ",
    "👍\n",
    "❤", // without its variation selector
    "👍\u200d",
    "👍\u{e0061}\u{e0062}\u{e007f}", // tag characters hiding "ab"
    "👍\u200d👎", // joined, but no such emoji
    "\u200d",
    ["👍"],
    null,
    undefined,
  ])
    assert.equal(isEmoji(bad), false, JSON.stringify(bad));
});

test("a reaction is read only if its key, message and room all match", () => {
  const room = "at:space/did:plc:alice/chat.atagents.roomSpace/a";
  const at = { author: "did:plc:alice", messageId: "m1", cid: "bafy1" };
  const { rkey, record } = reactionRecord(room, { ...at, emoji: "👍" });
  const read = (value, key = rkey) =>
    readReaction(room, "did:plc:bob", { rkey: key, value });
  assert.deepEqual(read(record), {
    by: "did:plc:bob",
    key: rkey,
    ...at,
    emoji: "👍",
    at: Date.parse(record.createdAt),
  });
  // Keyed correctly, but for something else.
  const other = (uri, cid = "bafy1", emoji = "👍") =>
    read({ subject: { uri, cid }, emoji }, reactionKey(uri, cid, emoji));
  const uri = messageUri(room, "did:plc:alice", "m1");
  assert.ok(other(uri));
  assert.equal(other(uri).at, undefined);
  for (const wrong of [
    uri.replace("roomSpace/a/", "roomSpace/b/"),
    uri.replace("roomSpace/a/", "roomSpace/ab/"),
    uri.replace(MESSAGE, "chat.atagents.room"),
    uri + "/x",
    uri + "?x",
    room,
    "at://did:plc:alice/" + MESSAGE + "/m1",
    uri.replace("did:plc:alice/" + MESSAGE, "alice/" + MESSAGE),
    "",
  ])
    assert.equal(other(wrong), undefined, wrong);
  assert.equal(other(uri, "bafy1", "hi"), undefined);
  assert.equal(read(record, "chosen"), undefined);
  assert.equal(read({ ...record, emoji: "👎" }), undefined);
  assert.equal(
    read({ ...record, subject: { ...record.subject, cid: "bafy2" } }),
    undefined,
  );
  for (const junk of [undefined, null, {}, { subject: 1, emoji: "👍" }])
    assert.equal(read(junk), undefined);
});

test("reacting twice counts once, and taking it back removes it", async () => {
  const { reactions, bob, alice, room, cid, on, calls } = await setup();
  const added = await reactions.set(bob, room, on);
  assert.equal(added.by, bob);
  assert.equal(added.cid, cid);
  await reactions.set(bob, room, on);
  await reactions.set(alice, room, on);
  const list = async () =>
    (await reactions.list(alice, room)).reactions.map((r) => [r.by, r.emoji]);
  assert.deepEqual((await list()).sort(), [
    [alice, "👍"],
    [bob, "👍"],
  ]);
  const off = await reactions.set(bob, room, { ...on, on: false });
  assert.deepEqual(off, { by: bob, key: added.key, removed: true });
  await reactions.set(bob, room, { ...on, on: false });
  assert.deepEqual(await list(), [[alice, "👍"]]);
  // Written under the derived key, by the reaction grant only.
  const [, session, , collection, rkey, record] = calls.find(
    ([name]) => name === "createRecord",
  );
  assert.equal(session.purpose, "reactions");
  assert.equal(collection, REACTION);
  assert.equal(rkey, reactionKey(messageUri(room, alice, "m1"), cid, "👍"));
  assert.deepEqual(record.subject, { uri: messageUri(room, alice, "m1"), cid });
  for (const [name, session] of calls)
    if (session?.purpose === "reactions")
      assert.ok(["createRecord", "deleteRecord"].includes(name), name);
    else assert.ok(!["createRecord", "deleteRecord"].includes(name), name);
});

test("reacting needs its own grant, membership and a message in the room", async () => {
  const s = await setup();
  const { reactions, bob, eve, room, on, denied, calls, pds } = s;
  const refused = (actor, change, code) =>
    assert.rejects(reactions.set(actor, room, { ...on, ...change }), { code });
  await refused(bob, { emoji: "ok" }, "InvalidEmoji");
  await refused(bob, { messageId: "../m1" }, "InvalidMessageId");
  await refused(bob, { messageId: ["m1"] }, "InvalidMessageId");
  await refused(bob, { author: "alice.test" }, "InvalidMessageId");
  await refused(bob, { on: "yes" }, "InvalidMessageId");
  assert.equal(calls.length, 0, "nothing was asked of a PDS");
  await refused(eve, {}, "NotMember");
  await refused(bob, { messageId: "m2" }, "MessageNotFound");
  // A non-member can stage a message in their own repo.
  await pds.spaces.createRecord({ did: eve }, room, MESSAGE, "m9", {});
  await refused(bob, { author: eve, messageId: "m9" }, "MessageNotFound");
  denied.add("reactions|" + bob);
  await refused(bob, {}, "ReactionGrantRequired");
  denied.clear();
  denied.add("participant|" + bob);
  await refused(bob, {}, "GrantRequired");
  assert.ok(!calls.some(([name]) => /^(create|delete)Record$/.test(name)));
});

test("a PDS's refusal to write becomes something a person can act on", async () => {
  const { reactions, spaces, bob, room, on } = await setup();
  for (const [error, code, retryAfter] of [
    [{ status: 401 }, "ReactionGrantRequired"],
    [{ name: "TokenRefreshError" }, "ReactionGrantRequired"],
    [{ status: 429, retryAfter: 9 }, "TooManyReactions", 9],
    [{ status: 403 }, "PdsRejected"],
    [{ status: 500 }, "Unavailable"],
    [{ status: 400, error: "RecordNotFound" }, "PdsRejected"],
  ]) {
    spaces.createRecord = async () => {
      throw Object.assign(new Error("x"), error);
    };
    await assert.rejects(reactions.set(bob, room, on), (e) => {
      assert.equal(e.code, code);
      assert.equal(e.retryAfter, retryAfter);
      return true;
    });
  }
});

// Puts many valid reactions in one account's repo, straight on its PDS.
async function flood(s, did, n) {
  const uri = (i) => messageUri(s.room, s.alice, "x" + i);
  for (let i = 0; i < n; i++)
    await s.pds.spaces.createRecord(
      { did },
      s.room,
      REACTION,
      reactionKey(uri(i), "bafy", "👍"),
      { subject: { uri: uri(i), cid: "bafy" }, emoji: "👍" },
    );
}

test("loading is capped, and one member's flood leaves room for the others", async () => {
  const s = await setup({ max: 50 });
  await flood(s, s.bob, 300);
  await s.reactions.set(s.alice, s.room, s.on);
  s.calls.length = 0;
  const { reactions, complete } = await s.reactions.list(s.bob, s.room);
  assert.equal(reactions.length, 50);
  assert.equal(complete, false);
  assert.ok(reactions.some((r) => r.by === s.alice));
  assert.ok(s.count("listRecords") <= 6, String(s.count("listRecords")));

  // Even from a server that ignores the page size it was asked for.
  const { listRecords } = s.spaces;
  s.spaces.listRecords = (credential, repo, collection, { cursor }) =>
    listRecords(credential, repo, collection, { cursor, limit: 300 });
  const greedy = await s.reactions.list(s.bob, s.room);
  assert.equal(greedy.reactions.length, 50);
  assert.equal(greedy.complete, false);
  // Nor does it look complete when that was its last page, or when members
  // after it weren't read at all.
  s.spaces.listRecords = async (_credential, repo) => ({
    records: repo === s.bob ? Array(51).fill({}) : [],
  });
  assert.equal((await s.reactions.list(s.bob, s.room)).complete, false);
  const many = await setup({ max: 50 });
  many.rooms.enter = async () => ({
    room: { uri: many.room },
    repos: Array.from({ length: 9 }, (_, i) => ({ repo: "did:plc:" + i })),
  });
  many.spaces.listRecords = async (_credential, repo) => ({
    records: Array(repo === "did:plc:0" ? 50 : 0).fill({}),
  });
  assert.equal((await many.reactions.list(many.bob)).complete, false);

  const under = await setup({ max: 400 });
  await flood(under, under.bob, 300);
  const all = await under.reactions.list(under.alice, under.room);
  assert.equal(all.reactions.length, 300);
  assert.equal(all.complete, true);
});

test("a member whose server fails is left out; junk is dropped", async () => {
  const s = await setup();
  await s.reactions.set(s.alice, s.room, s.on);
  await s.reactions.set(s.bob, s.room, s.on);
  await s.pds.spaces.createRecord({ did: s.bob }, s.room, REACTION, "junk", {
    emoji: "👍",
  });
  assert.equal(
    (await s.reactions.list(s.alice, s.room)).reactions.length,
    2,
    "junk isn't listed",
  );
  const { listRecords } = s.spaces;
  s.spaces.listRecords = (credential, repo, ...rest) => {
    if (repo === s.bob) throw new Error("down");
    return listRecords(credential, repo, ...rest);
  };
  const { reactions, complete } = await s.reactions.list(s.alice, s.room);
  assert.deepEqual(
    reactions.map((r) => r.by),
    [s.alice],
  );
  assert.equal(complete, false);
  await assert.rejects(s.reactions.list(s.eve, s.room), { code: "NotMember" });
});

test("changes since a cursor carry the last state, only when asked for", async () => {
  const { rooms, reactions, alice, bob, room, on, pds } = await setup();
  await reactions.set(bob, room, on);
  const { resumeCursor: cursor } = await rooms.history(alice, room, {
    cursor: "",
  });
  await reactions.set(bob, room, { ...on, on: false });
  await reactions.set(bob, room, { ...on, emoji: "🎉" });
  await reactions.set(bob, room, { ...on, emoji: "🚀" });
  await reactions.set(bob, room, { ...on, emoji: "🚀", on: false });
  // An update that no longer fits its key takes the reaction away.
  const { key } = await reactions.set(alice, room, { ...on, emoji: "👀" });
  await pds.spaces.putRecord({ did: alice }, room, REACTION, key, { x: 1 });
  const page = await rooms.history(alice, room, { cursor, reactions: true });
  assert.deepEqual(
    page.reactions.map((r) => [r.by, r.emoji ?? r.removed]).sort(),
    [
      [alice, true],
      [bob, "🎉"],
      [bob, true],
      [bob, true],
    ].sort(),
  );
  assert.deepEqual(page.messages, []);
  const plain = await rooms.history(alice, room, { cursor });
  assert.equal("reactions" in plain, false);
  assert.equal(plain.historyStatus, "caught_up");
});

function listener(events, actor, room, options) {
  const got = [];
  const ready = events.subscribe({
    actor,
    room,
    send: (event, data, id) => (got.push({ event, data, id }), true),
    close() {},
    ...options,
  });
  return { got, ready, of: (name) => got.filter((e) => e.event === name) };
}

test("the website hears of reactions live; no kind of agent stream does", async () => {
  const s = await setup();
  const { events, rooms, reactions, alice, bob, room, on } = s;
  const site = listener(events, alice, room, { reactions: true });
  const off = listener(events, alice, room, {});
  const agents = [
    {},
    { all: true },
    { hints: true },
    { identifiersOnly: true, authorized: async () => true },
  ].map((o) =>
    // Even if a caller asked for reactions by mistake.
    listener(events, alice, room, { agent: true, reactions: true, ...o }),
  );
  await Promise.all([site, off, ...agents].map((c) => c.ready));
  await reactions.set(bob, room, on);
  await tick(40);
  assert.equal(site.of("reactions").length, 1);
  const [{ data, id }] = site.of("reactions");
  assert.equal(data.reactions[0].emoji, "👍");
  assert.equal(data.resumeCursor, id);
  for (const { got } of [off, ...agents])
    assert.deepEqual(
      got.map((e) => e.event),
      ["ready"],
    );
  // With a message in the same read, both come in one event.
  reactions.set(bob, room, { ...on, emoji: "🎉" });
  await rooms.send(bob, room, { messageId: "m2", text: "hello" });
  await tick(40);
  const [both, ...rest] = site.got.slice(2);
  assert.deepEqual(rest, []);
  assert.equal(both.event, "messages");
  assert.equal(both.data.messages[0].messageId, "m2");
  assert.equal(both.data.reactions[0].emoji, "🎉");
  assert.equal(both.id, both.data.resumeCursor);
  for (const { of } of [off, ...agents])
    for (const { data } of of("messages")) assert.ok(!("reactions" in data));
});

test("a flood of reactions can't hold back a message, over real HTTP", async (t) => {
  const s = await site(t, { canReact: true });
  await s.signIn();
  let cursor = (await s.rooms.history(s.bob, s.room, { cursor: "" }))
    .resumeCursor;
  await flood(s, s.alice, 1500);
  await s.rooms.send(s.alice, s.room, { messageId: "m2", text: "Read me" });
  // Reads one stream until it ends or is up to date, as the page does.
  async function read() {
    const stop = new AbortController();
    const response = await s.request(
      "/api/room/events?" + new URLSearchParams({ room: s.room, cursor }),
      { signal: stop.signal },
    );
    const got = [];
    for await (const { event, data } of response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream())) {
      const body = JSON.parse(data);
      got.push({ event, ...body });
      if (body.resumeCursor) cursor = body.resumeCursor;
      if (event === "ready" || event === "paused") break;
    }
    stop.abort();
    return got;
  }
  const first = await read();
  assert.equal(first[0].event, "messages");
  assert.equal(first[0].messages[0].messageId, "m2");
  assert.equal(first[0].reactions.length, 1500);
  assert.equal(first.at(-1).code, "SlowClient", "too big for the buffer");
  assert.deepEqual(
    (await read()).map(({ event }) => event),
    ["ready"],
    "and nothing is sent again",
  );
});

test("a burst of reactions costs each open view one check per read, and messages still arrive", async () => {
  const s = await setup();
  const views = [s.alice, s.bob, s.alice, s.bob].map((did) =>
    listener(s.events, did, s.room, { reactions: true }),
  );
  await Promise.all(views.map((v) => v.ready));
  s.calls.length = 0;
  // All at once: coalesced into one read or two.
  await Promise.all(
    EMOJI.slice(0, REACTIONS_PER_MINUTE).map(({ emoji }) =>
      s.reactions.set(s.bob, s.room, { ...s.on, emoji }),
    ),
  );
  await tick(60);
  const burst = s.count("authorize") - REACTIONS_PER_MINUTE;
  assert.ok(burst <= 2 * 2 * 2, "checks for the views: " + burst);
  // Spread out, the worst case: one check per view for each.
  s.calls.length = 0;
  for (const { emoji } of EMOJI.slice(10, 20)) {
    await s.reactions.set(s.bob, s.room, { ...s.on, emoji });
    await tick(20);
  }
  const spread = s.count("authorize") - 10;
  assert.ok(spread <= 10 * views.length, "checks for the views: " + spread);
  await s.rooms.send(s.alice, s.room, { messageId: "m2", text: "still here" });
  await tick(40);
  for (const view of views) {
    assert.equal(view.of("messages").at(-1).data.messages[0].messageId, "m2");
    assert.equal(view.of("paused").length, 0);
  }
});

test("a cursor with too much after it says to start again, everywhere", async (t) => {
  const s = await setup();
  const { rooms, events, alice, room, pds } = s;
  const { resumeCursor: cursor } = await rooms.history(alice, room, {
    cursor: "",
  });
  await rooms.send(alice, room, { messageId: "m2", text: "new" });
  pds.space(room).flooded = true;
  await assert.rejects(rooms.history(alice, room, { cursor }), {
    code: "StartAgain",
  });
  const site = listener(events, alice, room, { cursor, reactions: true });
  const agent = listener(events, alice, room, { cursor, agent: true });
  const hints = listener(events, alice, room, {
    cursor,
    agent: true,
    hints: true,
  });
  await Promise.all([site, agent, hints].map((c) => c.ready));
  const size = events.size();
  assert.equal(size, 0, "every stream stopped instead of retrying");
  for (const { got } of [site, agent, hints])
    assert.deepEqual(got, [
      { event: "paused", data: { room, code: "StartAgain" }, id: undefined },
    ]);

  const mcp = await connect(t, rooms, alice);
  const refused = await mcp.callTool({
    name: "history",
    arguments: { room, cursor },
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.code, "history_restart_required");
  assert.match(refused.structuredContent.hint, /cursor ""/);
  assert.match(
    refused.structuredContent.hint,
    /old history to read, not new messages/,
  );
  const again = await mcp.callTool({
    name: "history",
    arguments: { room, cursor: "" },
  });
  assert.equal(again.structuredContent.messages.length, 2);
});

test("too many pages also says to start again; other failures don't", async () => {
  const s = await setup();
  const { resumeCursor: cursor } = await s.rooms.history(s.alice, s.room, {
    cursor: "",
  });
  await s.rooms.send(s.alice, s.room, { messageId: "m2", text: "new" });
  let page = 0;
  s.spaces.listRepoOps = async () => ({ ops: [{}], cursor: "p" + ++page });
  await assert.rejects(s.rooms.history(s.alice, s.room, { cursor }), {
    code: "StartAgain",
  });
  s.spaces.listRepoOps = async () => {
    throw Object.assign(new Error("x"), { status: 502, error: "BadPage" });
  };
  await assert.rejects(s.rooms.history(s.alice, s.room, { cursor }), {
    code: "Unavailable",
  });
});

async function connect(t, rooms, did) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await createMcpServer(rooms, did).connect(a);
  await client.connect(b);
  t.after(() => client.close());
  return client;
}

test("agents get no reaction tool, no reactions and no reaction grant", async (t) => {
  const s = await setup();
  const { rooms, reactions, alice, bob, room, on, restored } = s;
  await reactions.set(bob, room, on);
  const { resumeCursor: cursor } = await rooms.history(alice, room, {
    cursor: "",
  });
  await reactions.set(bob, room, { ...on, emoji: "🎉" });
  restored.length = 0;
  const mcp = await connect(t, rooms, alice);
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "accept_invitation",
    "history",
    "list_invitations",
    "list_rooms",
    "send",
    "start",
  ]);
  assert.doesNotMatch(JSON.stringify(tools), /react/i);
  for (const [name, args] of [
    ["list_rooms", {}],
    ["start", { room }],
    ["send", { room, messageId: "m2", text: "hi" }],
    ["history", { room, cursor: "" }],
    ["history", { room, cursor }],
    ["history", { room, cursor, reactions: true }],
    ["history", { room, pageCursor: "" }],
    ["history", { room }],
    ["list_invitations", {}],
    ["accept_invitation", { invite: "none" }],
  ]) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.doesNotMatch(JSON.stringify(result), /reaction|👍|🎉/, name);
  }
  assert.ok(restored.length);
  assert.ok(restored.every((purpose) => purpose === "participant"));
});

test("the reaction grant can create and delete reactions, nothing else", () => {
  assert.equal(
    REACTIONS,
    "atproto space:chat.atagents.roomSpace?authority=*&collection=chat.atagents.reaction&action=create&action=delete",
  );
  assert.doesNotMatch(PARTICIPANT, /reaction|delete/);
  assert.ok(exactScopes(REACTIONS, REACTIONS));
  assert.ok(
    exactScopes(
      "space:chat.atagents.roomSpace?skey=*&action=delete&action=create&collection=chat.atagents.reaction&authority=* atproto",
      REACTIONS,
    ),
    "normalized by the issuer",
  );
  for (const other of [
    undefined,
    "",
    "atproto",
    REACTIONS + " " + PARTICIPANT.split(" ")[1],
    REACTIONS + "&action=update",
    REACTIONS.replace("&action=delete", ""),
    REACTIONS.replace(REACTION, "*"),
  ])
    assert.equal(exactScopes(other, REACTIONS), false, String(other));
});

test("the permission is declared only once the rollout says so", () => {
  const scope = (reactions) =>
    clientMetadata("https://atagents.chat", { confidential: true, reactions })
      .scope;
  assert.doesNotMatch(scope(), /reaction/);
  const declared = scope(true).split(" ");
  for (const wanted of [...REACTIONS.split(" "), ...PARTICIPANT.split(" ")])
    assert.ok(declared.includes(wanted), wanted);
  const off = { declared: false, read: false, write: false };
  for (const value of [undefined, "", "1", "true", "on", "WRITE"])
    assert.deepEqual(reactionStage(value), off);
  assert.deepEqual(reactionStage("scope"), { ...off, declared: true });
  assert.deepEqual(reactionStage("read"), {
    declared: true,
    read: true,
    write: false,
  });
  assert.deepEqual(reactionStage("write"), {
    declared: true,
    read: true,
    write: true,
  });
});

// The real sign-in client, with only the issuer's answer replaced.
async function callback(t, granted, { purpose = "reactions", spaceType } = {}) {
  const stores = new Map();
  const atproto = createAtproto("http://127.0.0.1", {
    reactions: true,
    store: (name, ttl) => {
      stores.set(name, expiringStore(ttl));
      return stores.get(name);
    },
  });
  await stores.get("pds-state").set("s", {
    appState: JSON.stringify({
      appState: "app",
      purpose,
      scope: REACTIONS,
      spaceType: spaceType ?? "chat.atagents.roomSpace",
    }),
  });
  let signedOut = 0;
  t.mock.method(NodeOAuthClient.prototype, "callback", async () => ({
    session: {
      did: "did:plc:alice",
      getTokenInfo: async () => ({ scope: granted }),
      signOut: async () => void signedOut++,
    },
  }));
  const result = await atproto
    .callback(new URLSearchParams({ state: "s", code: "c" }), async () => true)
    .catch((error) => error);
  return { result, signedOut };
}

test("a reaction grant with anything extra or missing is refused and not kept", async (t) => {
  const good = await callback(t, REACTIONS);
  assert.equal(good.result.purpose, "reactions");
  assert.equal(good.signedOut, 0);
  for (const granted of [
    REACTIONS + " " + PARTICIPANT.split(" ")[2],
    REACTIONS + " transition:generic",
    "atproto",
  ]) {
    const { result, signedOut } = await callback(t, granted);
    assert.equal(result.reason, "scope", granted);
    assert.equal(signedOut, 1, granted);
  }
  const old = await callback(t, REACTIONS, { spaceType: "chat.old.space" });
  assert.equal(old.result.reason, "expired");
});

test("the reaction session is stored apart from the others", async (t) => {
  const did = "did:plc:" + "a".repeat(24);
  const names = [];
  const atproto = createAtproto("http://127.0.0.1", {
    store: (name) =>
      name === "pds-sessions"
        ? { get: async (key) => void names.push(key) }
        : expiringStore(1000),
  });
  for (const purpose of ["participant", "reactions"])
    await atproto.restore(purpose, did).catch(() => {});
  assert.deepEqual(names, [
    "participant|chat.atagents.roomSpace|" + did,
    "reactions|chat.atagents.roomSpace|" + did,
  ]);
});

test("Space calls name the account's own repo and the exact record", async () => {
  const sent = [];
  const session = {
    did: "did:plc:bob",
    fetchHandler: async (path, init) => {
      sent.push([path, JSON.parse(init.body)]);
      return Response.json({});
    },
  };
  const spaces = createSpaces({ resolve: async () => ({}) });
  await spaces.deleteRecord(session, "at:space/x", REACTION, "key");
  assert.deepEqual(sent, [
    [
      "/xrpc/com.atproto.space.deleteRecord",
      {
        space: "at:space/x",
        repo: "did:plc:bob",
        collection: REACTION,
        rkey: "key",
      },
    ],
  ]);
});

async function site(t, options) {
  const s = await setup();
  const { atproto } = s.pds;
  const origin = "http://127.0.0.1";
  const server = createApp({
    origin,
    atproto,
    rooms: s.rooms,
    events: s.events,
    ...(options && { reactions: s.reactions, ...options }),
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const jar = new Map();
  const request = async (path, init = {}) => {
    const response = await fetch(base + path, {
      redirect: "manual",
      ...init,
      headers: {
        origin,
        cookie: [...jar].map((pair) => pair.join("=")).join("; "),
        ...init.headers,
      },
    });
    for (const line of response.headers.getSetCookie())
      jar.set(...line.split(";")[0].split("="));
    return response;
  };
  const post = (path, body) =>
    request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const approve = async (response) =>
    request(
      "/oauth/callback" + new URL(response.headers.get("location")).search,
    );
  const signIn = async () =>
    approve(
      await request("/signin", {
        method: "POST",
        body: new URLSearchParams({ handle: "bob.test" }),
      }),
    );
  return { ...s, request, post, approve, signIn };
}

test("every reaction route is off until its stage", async (t) => {
  const paths = async (s) => {
    await s.signIn();
    const body = { ...s.on, room: s.room };
    return [
      (await s.request("/api/room/reactions?room=" + s.room)).status,
      (await s.post("/api/room/reactions", body)).status,
      (await s.request("/connect/reactions", { method: "POST" })).status,
      (await (await s.request("/api/session?details")).json()).reactions,
    ];
  };
  assert.deepEqual(await paths(await site(t)), [404, 404, 404, undefined]);
  assert.deepEqual(await paths(await site(t, { canReact: false })), [
    200,
    404,
    404,
    { canReact: false, granted: false },
  ]);
  const s = await site(t, { canReact: true });
  assert.equal((await s.post("/api/room/reactions", {})).status, 401);
  assert.equal(
    (await s.request("/api/room/reactions?room=" + s.room)).status,
    401,
  );
  assert.deepEqual(await paths(s), [
    200,
    200,
    303,
    { canReact: true, granted: false },
  ]);
});

test("the website asks for the reaction permission and then says it has it", async (t) => {
  const s = await site(t, { canReact: true });
  await s.signIn();
  const start = await s.request("/connect/reactions", { method: "POST" });
  assert.equal(start.status, 303);
  assert.equal((await s.approve(start)).headers.get("location"), "/");
  assert.ok(s.pds.grant("reactions", s.bob));
  assert.equal(s.pds.grant("participant", s.bob), undefined);
  const { reactions } = await (await s.request("/api/session?details")).json();
  assert.deepEqual(reactions, { canReact: true, granted: true });
});

test("only the room, message, emoji and on or off are taken from the browser", async (t) => {
  const s = await site(t, { canReact: true });
  await s.signIn();
  const response = await s.post("/api/room/reactions", {
    ...s.on,
    room: s.room,
    did: s.alice,
    repo: s.alice,
    collection: MESSAGE,
    rkey: "m1",
    cid: "bafyevil",
    subject: { uri: "at://evil", cid: "x" },
  });
  const added = await response.json();
  assert.deepEqual(
    [added.by, added.cid, added.key],
    [s.bob, s.cid, reactionKey(messageUri(s.room, s.alice, "m1"), s.cid, "👍")],
  );
  const wrong = await s.post("/api/room/reactions", {
    ...s.on,
    room: s.room,
    messageId: "nope",
  });
  assert.equal(wrong.status, 404);
  assert.equal((await wrong.json()).error, "MessageNotFound");
});

test("reacting is limited per account, by the minute and by the hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const s = await site(t, { canReact: true });
  await s.signIn();
  let sent = 0;
  const toggle = () =>
    s.post("/api/room/reactions", {
      ...s.on,
      room: s.room,
      on: sent++ % 2 === 0,
    });
  for (let minute = 0; minute < REACTIONS_PER_HOUR / 10; minute++) {
    for (let i = 0; i < REACTIONS_PER_MINUTE; i++)
      assert.equal((await toggle()).status, 200);
    if (!minute) {
      const response = await toggle();
      assert.equal(response.status, 429);
      const body = await response.json();
      assert.equal(body.error, "TooManyReactions");
      assert.ok(body.message);
      assert.ok(body.retryAfter > 0 && body.retryAfter <= 60);
    }
    t.mock.timers.tick(61_000);
  }
  assert.equal((await toggle()).status, 429, "the hour's allowance is used");
  assert.equal(
    (await s.request("/api/room/history?cursor=&room=" + s.room)).status,
    200,
    "reading and chatting go on",
  );
});

test("the page counts each account once per emoji, for this exact message", () => {
  const model = reactionModel();
  const at = { author: "a", messageId: "m", cid: "c" };
  const add = (by, emoji, extra) => ({
    by,
    key: emoji,
    emoji,
    at: 1,
    ...at,
    ...extra,
  });
  assert.deepEqual(model.on(at), []);
  assert.deepEqual(
    [...model.apply([add("x", "👍", { at: 3 }), add("y", "👍", { at: 1 })])],
    ["a/m"],
  );
  model.apply([add("x", "🎉", { at: 2 }), add("x", "👍", { at: 3 })]);
  assert.deepEqual(model.on(at), [
    { emoji: "👍", by: ["y", "x"] },
    { emoji: "🎉", by: ["x"] },
  ]);
  assert.deepEqual(model.on({ ...at, cid: "edited" }), []);
  assert.deepEqual(model.on({ ...at, cid: undefined }), []);
  assert.deepEqual(model.on({ ...at, messageId: "n" }), []);
  assert.deepEqual(
    [...model.apply([{ by: "y", key: "👍", removed: true }])],
    ["a/m"],
  );
  assert.equal(model.apply([{ by: "z", key: "👍", removed: true }]).size, 0);
  assert.deepEqual(model.on(at)[1], { emoji: "👍", by: ["x"] });
  // One account can't fill the message.
  model.apply(EMOJI.map(({ emoji }, i) => add("flood", emoji, { at: 10 + i })));
  const flood = model.on(at).filter(({ by }) => by.includes("flood"));
  assert.equal(flood.length, PER_MESSAGE);
});
