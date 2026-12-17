// M4 acceptance: invitations bound to one DID and removal, for a person and
// an agent (over MCP). Usage: ATAGENTS_PDS=http://127.0.0.1:<port> npm run test:kit
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/mcp.js";
import { account, world, PDS } from "./pds.mjs";

const skip = !PDS && "set ATAGENTS_PDS to a vlPDS from test/kit/pds/build.sh";
let w, alice, bob, eve, agent, room, mcp;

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
  [alice, bob, eve, agent] = await Promise.all(
    ["alice", "bob", "eve", "agent"].map((n) => account(n)),
  );
  await w.grant(alice, "owner");
  for (const who of [alice, bob, eve, agent]) await w.grant(who, "participant");
  ({ room } = await w.rooms.create(alice.did, { name: "Team" }));
  mcp = await tools(w.rooms, agent.did);
});

test(
  "a person invited by handle joins; only that DID can accept",
  { skip },
  async () => {
    await assert.rejects(w.rooms.history(bob.did, room), { code: "NotMember" });
    const { invite, did } = await w.rooms.invite(alice.did, room, bob.handle);
    assert.equal(did, bob.did);
    assert.deepEqual(await w.rooms.invitations(eve.did), []);
    await assert.rejects(w.rooms.accept(eve.did, invite), {
      code: "WrongAccount",
    });
    await assert.rejects(w.rooms.history(eve.did, room), { code: "NotMember" });
    assert.deepEqual(
      (await w.rooms.invitations(bob.did)).map((i) => i.invite),
      [invite],
    );
    await w.rooms.accept(bob.did, invite);
    await assert.rejects(w.rooms.accept(bob.did, invite), {
      code: "InviteNotFound",
    });
    await w.rooms.send(bob.did, room, { messageId: "b1", text: "joined" });
    assert.ok(
      (await w.rooms.members(alice.did, room)).members.includes(bob.did),
    );
    assert.ok((await w.rooms.list(bob.did)).includes(room));
  },
);

test("only the owner invites, lists, or removes", { skip }, async () => {
  await assert.rejects(w.rooms.invite(bob.did, room, eve.handle), {
    code: "NotOwner",
  });
  await assert.rejects(w.rooms.members(bob.did, room), { code: "NotOwner" });
  await assert.rejects(w.rooms.remove(bob.did, room, alice.did), {
    code: "NotOwner",
  });
});

test(
  "an agent accepts its own invitation over MCP; a person can't take it",
  { skip },
  async () => {
    const { invite } = await w.rooms.invite(alice.did, room, agent.handle);
    await assert.rejects(w.rooms.accept(bob.did, invite), {
      code: "WrongAccount",
    });
    const pending = await mcp("list_invitations", {});
    assert.deepEqual(pending.invitations, [{ invite, room, by: alice.did }]);
    assert.deepEqual(await mcp("accept_invitation", { invite }), { room });
    const sent = await mcp("send", {
      room,
      messageId: "g1",
      text: "agent here",
    });
    assert.equal(sent.authorDid, agent.did);
  },
);

test(
  "a removed person is denied on the next read and send",
  { skip },
  async () => {
    const before = await w.rooms.history(bob.did, room, { cursor: "" });
    await w.rooms.remove(alice.did, room, bob.did);
    await assert.rejects(
      w.rooms.history(bob.did, room, { cursor: before.resumeCursor }),
      {
        code: "NotMember",
      },
    );
    await assert.rejects(
      w.rooms.send(bob.did, room, { messageId: "b2", text: "still here?" }),
      {
        code: "NotMember",
      },
    );
    assert.ok(
      !(await w.rooms.members(alice.did, room)).members.includes(bob.did),
    );
  },
);

test("a removed agent is denied on its next tool call", { skip }, async () => {
  assert.ok((await mcp("history", { room })).messages.length > 0);
  await w.rooms.remove(alice.did, room, agent.did);
  assert.equal(
    (await mcp("history", { room })).code,
    "conversation_unavailable",
  );
  assert.equal(
    (await mcp("send", { room, messageId: "g2", text: "hello?" })).code,
    "conversation_unavailable",
  );
});
