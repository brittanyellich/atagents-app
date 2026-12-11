import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { RoomError } from "../src/rooms.js";
import { PARTICIPANT } from "../src/scopes.js";

const AGENT = "did:plc:agent";
const ROOM = "at:space/did:plc:o/chat.atagents.room/a";

// A fake PDS: approves whatever it is asked, as the agent's account.
function fakeAtproto() {
  const requests = new Map();
  return {
    requests,
    clientMetadata: {},
    resolve: async () => undefined,
    async authorize(actor, request) {
      const code = "c" + requests.size;
      requests.set(code, { actor, ...request });
      return new URL("https://pds.test/authorize?code=" + code);
    },
    async callback(params, acceptsState) {
      const request = requests.get(params.get("code"));
      if (!request || !(await acceptsState(request.state)))
        throw new Error("expired");
      return { did: AGENT, purpose: request.purpose, scope: request.scope };
    },
  };
}

function fakeRooms(calls) {
  return {
    async list(did) {
      calls.push(["list", did]);
      return [ROOM];
    },
    async open(did, room) {
      calls.push(["open", did, room]);
      throw new RoomError("NotMember", "no");
    },
    async send(did, room, input) {
      calls.push(["send", did, room, input.messageId, input.text]);
      return { messageId: input.messageId, authorDid: did, cid: "bafy" };
    },
    async history(did, room, options) {
      calls.push(["history", did, room, options.cursor, options.pageCursor]);
      return { room, messages: [] };
    },
  };
}

async function connect(t) {
  const calls = [];
  const atproto = fakeAtproto();
  const server = createApp({
    origin: "http://127.0.0.1",
    atproto,
    rooms: fakeRooms(calls),
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = (path, init = {}) =>
    fetch(base + path, { redirect: "manual", ...init });

  const reg = await go("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: ["http://127.0.0.1:5555/cb"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const auth = await go(
    "/authorize?" +
      new URLSearchParams({
        client_id,
        response_type: "code",
        redirect_uri: "http://127.0.0.1:5555/cb",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s1",
        scope: "chat",
      }),
  );
  assert.equal(auth.status, 303);
  const cookie = auth.headers.getSetCookie()[0].split(";")[0];
  const transaction = new URL(
    auth.headers.get("location"),
    base,
  ).searchParams.get("transaction");
  assert.equal(
    (await go("/oauth/connect?transaction=" + transaction)).status,
    400,
    "the connect page needs the browser that started it",
  );
  const form = await go("/oauth/connect", {
    method: "POST",
    headers: { cookie, origin: "http://127.0.0.1" },
    body: new URLSearchParams({ transaction, actor: "@agent.test" }),
  });
  assert.equal(form.status, 303);
  const [pdsRequest] = atproto.requests.values();
  assert.deepEqual(
    [pdsRequest.actor, pdsRequest.purpose, pdsRequest.scope],
    ["agent.test", "participant", PARTICIPANT],
  );
  const back = await go(
    "/oauth/callback?code=" +
      new URL(form.headers.get("location")).searchParams.get("code"),
    { headers: { cookie } },
  );
  assert.equal(back.status, 303);
  const redirect = new URL(back.headers.get("location"));
  assert.equal(redirect.searchParams.get("state"), "s1");
  const token = await go("/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id,
      code: redirect.searchParams.get("code"),
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1:5555/cb",
    }),
  });
  assert.equal(token.status, 200);
  const tokens = await token.json();
  let id = 0;
  const rpc = (method, params, bearer = tokens.access_token) =>
    go("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + bearer,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
  const callTool = async (name, args) =>
    (await (await rpc("tools/call", { name, arguments: args })).json()).result;
  return { go, rpc, callTool, calls, tokens, client_id };
}

test("an agent connects over MCP OAuth and acts only as its own DID", async (t) => {
  const { rpc, callTool, calls } = await connect(t);
  const listed = await (await rpc("tools/list", {})).json();
  assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), [
    "accept_invitation",
    "history",
    "list_invitations",
    "list_rooms",
    "send",
    "start",
  ]);
  assert.deepEqual((await callTool("list_rooms", {})).structuredContent, {
    rooms: [ROOM],
  });
  const sent = await callTool("send", {
    room: ROOM,
    messageId: "m1",
    text: "hi",
  });
  assert.equal(sent.structuredContent.authorDid, AGENT);
  const denied = await callTool("start", { room: ROOM });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.code, "conversation_unavailable");
  const both = await callTool("history", {
    room: ROOM,
    cursor: "",
    pageCursor: "",
  });
  assert.equal(both.structuredContent.code, "invalid_history_cursor");
  await callTool("history", { room: ROOM, cursor: "" });
  assert.deepEqual(calls, [
    ["list", AGENT],
    ["send", AGENT, ROOM, "m1", "hi"],
    ["open", AGENT, ROOM],
    ["history", AGENT, ROOM, "", undefined],
  ]);
});

test("MCP needs a valid token, and revoking a connection ends it", async (t) => {
  const { go, rpc, tokens, client_id } = await connect(t);
  assert.equal((await rpc("tools/list", {}, "nope")).status, 401);
  assert.equal((await rpc("tools/list", {})).status, 200);
  const revoked = await go("/revoke", {
    method: "POST",
    body: new URLSearchParams({ client_id, token: tokens.refresh_token }),
  });
  assert.equal(revoked.status, 200);
  assert.equal((await rpc("tools/list", {})).status, 401);
  const refreshed = await go("/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id,
      refresh_token: tokens.refresh_token,
    }),
  });
  assert.equal(refreshed.status, 400);
});
