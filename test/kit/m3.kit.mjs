// M3 acceptance: an agent account uses the MCP tools as itself against a
// disposable vlPDS. Usage: ATAGENTS_PDS=http://127.0.0.1:<port> npm run test:kit
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/mcp.js";
import { account, world, PDS } from "./pds.mjs";

const skip = !PDS && "set ATAGENTS_PDS to a vlPDS from test/kit/pds/build.sh";
let w, alice, agent, roomA, roomB, mcp;

async function tools(rooms, did) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(rooms, did).connect(a);
  const client = new Client({ name: "kit", version: "0" });
  await client.connect(b);
  return async (name, args) =>
    (await client.callTool({ name, arguments: args })).structuredContent;
}

before(async () => {
  if (skip) return;
  w = world();
  [alice, agent] = await Promise.all([account("alice"), account("agent")]);
  await w.grant(alice, "owner");
  await w.grant(alice, "participant");
  ({ room: roomA } = await w.rooms.create(alice.did, { name: "A" }));
  ({ room: roomB } = await w.rooms.create(alice.did, { name: "B" }));
  const owner = await w.atproto.restore("owner", alice.did);
  await w.spaces.putMembers(owner, roomA, [
    { did: agent.did, read: true, write: true },
  ]);
  mcp = await tools(w.rooms, agent.did);
});

test(
  "an agent without its own grant is refused, never served as the owner",
  { skip },
  async () => {
    assert.equal(
      (await mcp("history", { room: roomA })).code,
      "conversation_unavailable",
    );
    await w.grant(agent, "participant");
  },
);

test("an agent reads and posts in its room as itself", { skip }, async () => {
  await w.rooms.send(alice.did, roomA, {
    messageId: "h1",
    text: "hello agent",
  });
  assert.equal((await mcp("start", { room: roomA })).name, "A");
  const sent = await mcp("send", {
    room: roomA,
    messageId: "g1",
    text: "hello human",
  });
  assert.equal(sent.authorDid, agent.did);
  const seen = await w.rooms.history(alice.did, roomA);
  assert.deepEqual(
    seen.messages.map((m) => [m.authorDid, m.text]),
    [
      [alice.did, "hello agent"],
      [agent.did, "hello human"],
    ],
  );
  const first = await mcp("history", { room: roomA, cursor: "" });
  await w.rooms.send(alice.did, roomA, { messageId: "h2", text: "next" });
  const next = await mcp("history", {
    room: roomA,
    cursor: first.resumeCursor,
  });
  assert.deepEqual(
    next.messages.map((m) => m.text),
    ["next"],
  );
  assert.equal(
    (await mcp("send", { room: roomA, messageId: "g1", text: "other" })).code,
    "idempotency_conflict",
  );
});

test(
  "an agent in room A is denied room B with a valid grant",
  { skip },
  async () => {
    for (const [name, args] of [
      ["start", { room: roomB }],
      ["history", { room: roomB }],
      ["send", { room: roomB, messageId: "x1", text: "hi" }],
    ])
      assert.equal(
        (await mcp(name, args)).code,
        "conversation_unavailable",
        name,
      );
    assert.ok(
      (await w.rooms.history(alice.did, roomB)).messages.every(
        (m) => m.authorDid !== agent.did,
      ),
    );
  },
);
