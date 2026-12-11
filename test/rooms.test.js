import assert from "node:assert/strict";
import { test } from "node:test";
import { createRooms, parseRoom } from "../src/rooms.js";

const OWNER = "did:plc:owner";
const AGENT = "did:plc:agent";
const ROOM_A = `at://${OWNER}/space/chat.atagents.room/a`;
const ROOM_B = `at://${OWNER}/space/chat.atagents.room/b`;

// Grants are stored per purpose and DID. The owner holds both an owner
// setup grant and a participant grant; the agent holds only its own.
function setup({ agentGrant = true } = {}) {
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
        });
      return { did: session.did, space };
    },
    async listMessages(credential, space) {
      calls.push(["list", credential.did, space]);
      return { messages: [], space };
    },
    async createMessage(session, space, write) {
      calls.push(["create", session.did, space, write.rkey]);
      return { uri: `${space}/${session.did}/${write.rkey}` };
    },
  };
  const restore = async (purpose, did) => {
    const session = grants.get(purpose + "|" + did);
    if (!session) throw new Error("no session");
    return session;
  };
  return {
    rooms: createRooms({ grants: { restore }, spaces }),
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
  for (const uri of [
    `at://${OWNER}/space/other.type/a`,
    `at://${OWNER}/space/chat.atagents.room/a/extra`,
    `at://nope/space/chat.atagents.room/a`,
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
