import assert from "node:assert/strict";
import { test } from "node:test";
import { createRooms, parseRoom } from "../src/rooms.js";
import { expiringStore } from "../src/store.js";

const OWNER = "did:plc:owner";
const AGENT = "did:plc:agent";
const ROOM_A = `at:space/${OWNER}/chat.atagents.room/a`;
const ROOM_B = `at:space/${OWNER}/chat.atagents.room/b`;

// Grants are stored per purpose and DID. The owner holds both an owner
// setup grant and a participant grant; the agent holds only its own.
function setup({ agentGrant = true, createError } = {}) {
  const grants = new Map([
    ["owner|" + OWNER, { did: OWNER }],
    ["participant|" + OWNER, { did: OWNER }],
  ]);
  if (agentGrant) grants.set("participant|" + AGENT, { did: AGENT });
  const members = new Map([
    [ROOM_A, new Set([OWNER, AGENT])],
    [ROOM_B, new Set([OWNER])],
  ]);
  const calls = [];
  const spaces = {
    async authorize(session, space) {
      calls.push(["authorize", session.did, space]);
      if (!members.get(space)?.has(session.did))
        throw Object.assign(new Error("denied"), {
          code: "AccountNotAuthorized",
          step: "authorizeSpaceSync",
          status: 403,
          error: "AccountNotAuthorized",
        });
      return { did: session.did, space };
    },
    async listWriters(credential) {
      calls.push(["list", credential.did, credential.space]);
      return [];
    },
    async putMembers(session, space, list) {
      calls.push(["put", session.did, space, list.map((m) => m.did)]);
      for (const m of list) members.get(space).add(m.did);
    },
    async removeMembers(session, space, dids) {
      calls.push(["remove", session.did, space, dids]);
      for (const did of dids) members.get(space).delete(did);
    },
    async createSpace(session, skey) {
      calls.push(["createSpace", session.did]);
      if (createError) throw createError;
      return `at:space/${session.did}/chat.atagents.room/${skey}`;
    },
    async putRecord(session, space, collection, rkey) {
      calls.push(["putRecord", session.did, collection, rkey]);
    },
    async createRecord(session, space, collection, rkey) {
      calls.push(["create", session.did, space, rkey]);
      return { cid: "bafy" };
    },
  };
  const restore = async (purpose, did) => {
    const session = grants.get(purpose + "|" + did);
    if (!session) throw new Error("no session");
    return session;
  };
  return {
    rooms: createRooms({
      grants: { restore },
      spaces,
      store: (_n, ttl) => expiringStore(ttl),
      resolve: async (actor) =>
        ({ "agent.test": { did: AGENT }, "eve.test": { did: "did:plc:eve" } })[
          actor
        ],
    }),
    members,
    calls,
  };
}

test("an agent in room A can read and send in room A", async () => {
  const { rooms, calls } = setup();
  await rooms.history(AGENT, ROOM_A);
  await rooms.send(AGENT, ROOM_A, { messageId: "m1", text: "hi" });
  assert.deepEqual(calls, [
    ["authorize", AGENT, ROOM_A],
    ["list", AGENT, ROOM_A],
    ["authorize", AGENT, ROOM_A],
    ["create", AGENT, ROOM_A, "m1"],
  ]);
});

test("a member of room A with a valid grant is denied room B", async () => {
  const { rooms, calls } = setup();
  await assert.rejects(rooms.history(AGENT, ROOM_B), { code: "NotMember" });
  await assert.rejects(
    rooms.send(AGENT, ROOM_B, { messageId: "m1", text: "hi" }),
    { code: "NotMember" },
  );
  assert.ok(calls.every(([op]) => op === "authorize"));
});

test("an agent without its own grant never uses the owner's access", async () => {
  const { rooms, calls } = setup({ agentGrant: false });
  await assert.rejects(rooms.history(AGENT, ROOM_A), {
    code: "GrantRequired",
  });
  await assert.rejects(
    rooms.send(AGENT, ROOM_A, { messageId: "m1", text: "hi" }),
    { code: "GrantRequired" },
  );
  assert.deepEqual(calls, []);
});

test("membership is checked on every request, not cached", async () => {
  const { rooms, members } = setup();
  await rooms.history(AGENT, ROOM_A);
  members.get(ROOM_A).delete(AGENT);
  await assert.rejects(rooms.history(AGENT, ROOM_A), { code: "NotMember" });
});

test("only chat room Space URIs are accepted", () => {
  assert.deepEqual(parseRoom(ROOM_A), {
    uri: ROOM_A,
    authority: OWNER,
    skey: "a",
  });
  assert.equal(
    parseRoom(`at://${OWNER}/space/chat.atagents.room/a`).uri,
    ROOM_A,
  );
  for (const uri of [
    `at:space/${OWNER}/other.type/a`,
    `at:space/${OWNER}/chat.atagents.room/a/extra`,
    `at:space/nope/chat.atagents.room/a`,
    "",
  ])
    assert.throws(() => parseRoom(uri), { code: "InvalidRoom" });
});

test("sends validate the message ID and text before any access", async () => {
  const { rooms, calls } = setup();
  for (const input of [
    { messageId: "Bad!", text: "hi" },
    { messageId: "m1", text: "" },
    { messageId: "m1", text: "x".repeat(4097) },
  ])
    await assert.rejects(rooms.send(AGENT, ROOM_A, input));
  assert.deepEqual(calls, []);
});

test("an invitation is accepted only by the DID it names", async () => {
  const { rooms, members } = setup();
  const { invite, did } = await rooms.invite(OWNER, ROOM_B, "agent.test");
  assert.equal(did, AGENT);
  await assert.rejects(rooms.accept("did:plc:eve", invite), {
    code: "WrongAccount",
  });
  await assert.rejects(rooms.invite(AGENT, ROOM_A, "eve.test"), {
    code: "NotOwner",
  });
  await rooms.accept(AGENT, invite);
  assert.ok(members.get(ROOM_B).has(AGENT));
  await assert.rejects(rooms.accept(AGENT, invite), {
    code: "InviteNotFound",
  });
  await rooms.history(AGENT, ROOM_B);
});

test("removal is enforced on the member's next request", async () => {
  const { rooms } = setup();
  await rooms.history(AGENT, ROOM_A);
  await rooms.remove(OWNER, ROOM_A, AGENT);
  await assert.rejects(rooms.history(AGENT, ROOM_A), { code: "NotMember" });
  await assert.rejects(
    rooms.send(AGENT, ROOM_A, { messageId: "m1", text: "hi" }),
    { code: "NotMember" },
  );
});

test("creating a room needs both the chat and room setup grants", async () => {
  const { rooms, calls } = setup();
  await assert.rejects(rooms.create(AGENT, { name: "Agent room" }), {
    code: "OwnerGrantRequired",
  });
  const created = await rooms.create(OWNER, { name: " Brittanys Room " });
  assert.equal(created.name, "Brittanys Room");
  assert.match(
    created.room,
    /^at:space\/did:plc:owner\/chat\.atagents\.room\//,
  );
  assert.ok((await rooms.list(OWNER)).includes(created.room));
  assert.deepEqual(calls.slice(0, 2), [
    ["createSpace", OWNER],
    ["putRecord", OWNER, "chat.atagents.room", "self"],
  ]);
});

test("without the chat grant, creating a room says to connect first", async () => {
  const { rooms, calls } = setup();
  const owner = "did:plc:setup-only";
  const restore = async (purpose, did) =>
    purpose === "owner" && did === owner ? { did } : undefined;
  const limited = createRooms({
    grants: { restore },
    spaces: {},
    store: (_n, ttl) => expiringStore(ttl),
    resolve: async () => undefined,
  });
  await assert.rejects(limited.create(owner, { name: "Room" }), {
    code: "GrantRequired",
    message: "Connect to chat first.",
  });
  assert.deepEqual(calls, []);
});

test("a PDS refusal is passed on with its message", async () => {
  const refusal = Object.assign(new Error("this account governs 10 spaces"), {
    status: 400,
  });
  await assert.rejects(
    setup({ createError: refusal }).rooms.create(OWNER, { name: "Room" }),
    {
      code: "PdsRejected",
      message:
        "Your PDS didn't create the room: this account governs 10 spaces",
    },
  );
  const outage = Object.assign(new Error("bad gateway"), { status: 502 });
  await assert.rejects(
    setup({ createError: outage }).rooms.create(OWNER, { name: "Room" }),
    { code: "Unavailable" },
  );
});

test("a failed admission logs a redacted reason", async (t) => {
  const lines = [];
  t.mock.method(console, "warn", (line) => lines.push(JSON.parse(line)));
  const { rooms } = setup();
  await assert.rejects(rooms.history(AGENT, ROOM_B), { code: "NotMember" });
  assert.deepEqual(lines, [
    {
      event: "space_authorize_failed",
      actor: AGENT,
      space: ROOM_B,
      step: "authorizeSpaceSync",
      status: 403,
      error: "AccountNotAuthorized",
      message: "denied",
    },
  ]);
});
