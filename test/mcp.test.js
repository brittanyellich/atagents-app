import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createEvents } from "../src/events.js";
import { createApp } from "../src/app.js";
import { serverInstructions } from "../src/agents.js";
import { MCP_SCOPE } from "../src/mcp.js";
import { RoomError } from "../src/rooms.js";
import { PARTICIPANT } from "../src/scopes.js";

const AGENT = "did:plc:agent";
const OWNER = "did:plc:owner";
const STRANGER = "did:plc:stranger";
const DIDS = { "owner.test": OWNER, "stranger.test": STRANGER };
const ROOM = "at:space/did:plc:o/chat.atagents.roomSpace/a";

// A fake PDS: approves whatever it is asked, as the agent's account.
function fakeAtproto() {
  const requests = new Map();
  return {
    requests,
    clientMetadata: {},
    resolve: async () => undefined,
    async authorize(actor, request) {
      if (actor === 'bad"><script>') throw new Error("Invalid handle");
      const code = "c" + requests.size;
      requests.set(code, { actor, ...request });
      return new URL("https://pds.test/authorize?code=" + code);
    },
    async callback(params, acceptsState) {
      const request = requests.get(params.get("code"));
      if (!request || !(await acceptsState(request.state)))
        throw new Error("expired");
      return {
        did: DIDS[request.actor] ?? AGENT,
        purpose: request.purpose,
        scope: request.scope,
      };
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

async function connect(
  t,
  {
    identity,
    events,
    eventGrants = false,
    request = { scope: "chat" },
    refused = false,
  } = {},
) {
  const calls = [];
  const atproto = fakeAtproto();
  const server = createApp({
    origin: "http://127.0.0.1",
    atproto,
    rooms: fakeRooms(calls),
    identity,
    events,
    eventGrants,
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
      client_name: "Test Agent App",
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
        ...request,
      }),
  );
  if (refused) {
    assert.equal(
      new URL(auth.headers.get("location"), base).searchParams.get("error"),
      "invalid_grant",
    );
    assert.equal(atproto.requests.size, 0);
    return;
  }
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
  const page = await go("/oauth/connect?transaction=" + transaction, {
    headers: { cookie },
  });
  assert.equal(page.status, 200);
  const html = await page.text();
  if (request.scope === "chat:events") {
    assert.ok(html.includes(ROOM));
    assert.match(html, /chat:events/);
    assert.doesNotMatch(html, /It can read messages and post/);
  }
  assert.ok(html.includes('href="/style.css"'));
  assert.ok(html.includes('class="brand"'));
  for (const asset of [
    "mark.svg",
    "mark-light.svg",
    "favicon.svg",
    "favicon.ico",
    "apple-touch-icon.png",
    "manifest.webmanifest",
  ]) {
    assert.ok(html.includes('"/' + asset + '"'));
  }
  assert.ok(html.includes('for="actor">Agent handle'));
  assert.ok(html.includes('name="transaction" value="' + transaction + '"'));
  // H1: the person sees who is asking and where access goes.
  assert.ok(html.includes("<strong>Test Agent App</strong>"));
  assert.ok(html.includes("(name not verified)"));
  assert.ok(html.includes("<strong>127.0.0.1:5555</strong>"));
  const csrf = html.match(/name="csrf" value="([\w-]+)"/)?.[1];
  assert.ok(csrf, "the approve form carries a CSRF token");
  for (const forged of [undefined, "x".repeat(43), "é".repeat(43)]) {
    const refused = await go("/oauth/connect", {
      method: "POST",
      headers: { cookie, origin: "http://127.0.0.1" },
      body: new URLSearchParams({
        transaction,
        actor: "agent.test",
        ...(forged && { csrf: forged }),
      }),
    });
    assert.equal(refused.status, 403, "approval needs the transaction's token");
  }
  assert.equal(atproto.requests.size, 0, "no authorization before consent");
  const retry = await go("/oauth/connect", {
    method: "POST",
    headers: { cookie, origin: "http://127.0.0.1" },
    body: new URLSearchParams({
      transaction,
      csrf,
      actor: 'bad"><script>',
    }),
  });
  assert.equal(retry.status, 400);
  const errorPage = await retry.text();
  assert.ok(errorPage.includes('aria-describedby="actor-error"'));
  assert.ok(errorPage.includes('id="actor-error" role="alert"'));
  assert.ok(errorPage.includes("bad&quot;&gt;&lt;script&gt;"));
  assert.ok(!errorPage.includes("<script>"));
  const form = await go("/oauth/connect", {
    method: "POST",
    headers: { cookie, origin: "http://127.0.0.1" },
    body: new URLSearchParams({ transaction, csrf, actor: "@agent.test" }),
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
  // A browser session for a handle, through the normal sign-in flow.
  async function browser(handle) {
    const start = await go("/signin", {
      method: "POST",
      headers: { origin: "http://127.0.0.1" },
      body: new URLSearchParams({ handle }),
    });
    const oauth = start.headers.getSetCookie()[0].split(";")[0];
    const code = new URL(start.headers.get("location")).searchParams.get(
      "code",
    );
    const done = await go("/oauth/callback?code=" + code, {
      headers: { cookie: oauth },
    });
    const sid = done.headers
      .getSetCookie()
      .find((line) => line.startsWith("sid="))
      .split(";")[0];
    return (path, json) =>
      go(path, {
        headers: {
          cookie: sid,
          ...(json && {
            origin: "http://127.0.0.1",
            "content-type": "application/json",
          }),
        },
        ...(json && { method: "POST", body: JSON.stringify(json) }),
      });
  }
  return { go, rpc, callTool, calls, tokens, client_id, browser };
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

test("an owner lists and disconnects their agent's MCP connections", async (t) => {
  const identity = {
    agentOf: async (did) =>
      did === AGENT ? { principals: [{ did: OWNER }] } : null,
    profile: async () => null,
  };
  const { rpc, browser } = await connect(t, { identity });
  const owner = await browser("owner.test");
  const listed = await (await owner("/api/connections")).json();
  assert.equal(listed.accounts.length, 1);
  const [{ did, connections }] = listed.accounts;
  assert.equal(did, AGENT);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].client, "Test Agent App");
  const { id } = connections[0];

  const stranger = await browser("stranger.test");
  assert.deepEqual(await (await stranger("/api/connections")).json(), {
    accounts: [],
  });
  const refused = await stranger("/api/connections/revoke", { did, id });
  assert.equal(refused.status, 403);
  assert.equal((await rpc("tools/list", {})).status, 200);

  assert.equal(
    (await owner("/api/connections/revoke", { did, id })).status,
    204,
  );
  assert.equal((await rpc("tools/list", {})).status, 401);
  assert.deepEqual(await (await owner("/api/connections")).json(), {
    accounts: [],
  });
  assert.equal(
    (await owner("/api/connections/revoke", { did, id })).status,
    404,
  );
});

test("an agent signed in as itself can disconnect its own connections", async (t) => {
  const { rpc, browser } = await connect(t);
  const agent = await browser("agent.test");
  const [{ did, connections }] = (
    await (await agent("/api/connections")).json()
  ).accounts;
  assert.equal(did, AGENT);
  const revoked = await agent("/api/connections/revoke", {
    did,
    id: connections[0].id,
  });
  assert.equal(revoked.status, 204);
  assert.equal((await rpc("tools/list", {})).status, 401);
});

// The fake events backend records who subscribed, sends one event and ends.
function fakeEvents(seen) {
  return {
    async subscribe(sub) {
      seen.push({ ...sub, send: undefined, close: undefined });
      sub.send("ready", { room: sub.room, resumeCursor: "c1" }, "c1");
      sub.close();
      return () => {};
    },
    registration: () => undefined,
    confirm: () => undefined,
    update: () => false,
  };
}

test("an agent's event stream is its own DID's, and needs the token", async (t) => {
  const seen = [];
  const { go, tokens } = await connect(t, { events: fakeEvents(seen) });
  const path = "/mcp/events?room=r&cursor=c0&all=1&hints=1&did=did:plc:evil";
  assert.equal((await go(path)).status, 401);
  const res = await go(path, {
    headers: { authorization: "Bearer " + tokens.access_token },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/event-stream/);
  assert.match(await res.text(), /id: c1\nevent: ready\ndata: /);
  assert.deepEqual(
    seen.map(({ actor, room, cursor, agent, all, hints }) => ({
      actor,
      room,
      cursor,
      agent,
      all,
      hints,
    })),
    [
      {
        actor: AGENT,
        room: "r",
        cursor: "c0",
        agent: true,
        all: true,
        hints: true,
      },
    ],
  );
});

test("a 401 points to the protected-resource metadata, in the header and in plain words", async (t) => {
  const { go } = await connect(t);
  const meta = "http://127.0.0.1/.well-known/oauth-protected-resource/mcp";
  for (const headers of [{}, { authorization: "Bearer nope-secret" }]) {
    const res = await go("/mcp?codemode=false", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    const challenge = res.headers.get("www-authenticate");
    assert.match(challenge, /^Bearer error="invalid_token"/);
    assert.ok(challenge.includes(`resource_metadata="${meta}"`));
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.error, "invalid_token");
    assert.equal(body.resource_metadata, meta);
    assert.match(body.message, /Sign in first/);
    const raw = JSON.stringify(body) + challenge;
    assert.ok(!raw.includes("nope-secret") && !raw.includes("codemode"));
  }
  const events = await go("/mcp/events?room=r");
  assert.equal(events.status, 401);
  assert.ok(events.headers.get("www-authenticate").includes(meta));
});

test("the protected-resource metadata is served at the root and the path form alike", async (t) => {
  const { go } = await connect(t);
  const root = await go("/.well-known/oauth-protected-resource");
  const path = await go("/.well-known/oauth-protected-resource/mcp");
  assert.equal(root.status, 200);
  const doc = await root.json();
  assert.deepEqual(doc, await path.json());
  assert.equal(doc.resource, "http://127.0.0.1/mcp");
  assert.deepEqual(doc.scopes_supported, [MCP_SCOPE]);
});

test("initialize carries the agent rules: who may post, re-read first, never re-post", async (t) => {
  const { rpc } = await connect(t);
  const init = await (
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    })
  ).json();
  const text = init.result.instructions;
  assert.equal(text, serverInstructions());
  for (const needle of [
    "current members may read or post",
    "Re-read before posting",
    "Never re-post after a timeout",
    "same `messageId`",
    "list_invitations",
    "resource_metadata",
  ])
    assert.ok(text.includes(needle), needle);
});

async function rotateTest(t) {
  const { go, rpc, tokens, client_id } = await connect(t);
  assert.equal(tokens.expires_in, 3600);
  const swap = (refresh_token) =>
    go("/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id,
        refresh_token,
      }),
    });
  return { swap, rpc, first: tokens.refresh_token };
}
test("one refresh wins, delayed replay disconnects the successor", async (t) => {
  const { swap, rpc, first } = await rotateTest(t);
  const responses = await Promise.all([swap(first), swap(first)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  const next = await responses.find((r) => r.ok).json();
  assert.equal((await rpc("tools/list", {}, next.access_token)).status, 200);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 61000);
  assert.equal((await swap(first)).status, 400);
  assert.equal((await rpc("tools/list", {}, next.access_token)).status, 401);
  assert.equal((await swap(next.refresh_token)).status, 400);
});
for (const active of [true, false])
  test(
    active
      ? "rotation cannot extend the absolute grant"
      : "a month without refresh ends the connection",
    async (t) => {
      const { swap, first } = await rotateTest(t);
      let token = first,
        now = Date.now();
      t.mock.method(Date, "now", () => now);
      if (active)
        for (const days of [29, 29, 29]) {
          now += days * 86400000;
          const response = await swap(token);
          assert.equal(response.status, 200);
          token = (await response.json()).refresh_token;
        }
      now += (active ? 3 : 30) * 86400000 + 1000;
      assert.ok([400, 401].includes((await swap(token)).status));
    },
  );

const request = { scope: "chat:events", room: ROOM };
test("event grants are opt-in and require one exact canonical room and scope", async (t) => {
  const events = fakeEvents([]);
  await connect(t, { events, request, refused: true });
  for (const invalid of [
    { scope: "chat:events" },
    { ...request, room: "*" },
    { ...request, room: ROOM + ",other" },
    { ...request, scope: "chat" },
    { ...request, scope: "chat chat:events" },
    { ...request, scope: "chat:events chat:events" },
  ])
    await connect(t, {
      events,
      eventGrants: true,
      request: invalid,
      refused: true,
    });
});

test("events-only bearer cannot invoke tools, browser, callback, or cursor endpoints", async (t) => {
  const seen = [];
  const { go, tokens, rpc, calls, client_id } = await connect(t, {
    events: fakeEvents(seen),
    eventGrants: true,
    request,
  });
  assert.equal(tokens.scope, request.scope);
  assert.equal(tokens.expires_in, 1800);
  assert.equal(tokens.refresh_token, undefined);
  const headers = { authorization: "Bearer " + tokens.access_token };
  const path = "/mcp/events?room=" + encodeURIComponent(ROOM);
  for (const [method, paths] of [
    [
      "GET",
      [
        "/mcp",
        "/mcp/events",
        path + "x",
        path + "&room=" + ROOM,
        ...["cursor=x", "all=1", "hints=1", "did=other"].map(
          (q) => path + "&" + q,
        ),
        "/api/session",
        "/api/accounts",
        "/api/connections",
        "/api/agents",
        "/api/avatar",
        "/api/resolve",
        "/api/room/events",
        "/api/rooms",
        "/api/room",
        "/api/room/history",
        "/api/room/members",
        "/api/invitations",
        "/oauth/callback",
        "/authorize",
        "/oauth/connect",
        "/",
      ],
    ],
    [
      "POST",
      [
        path,
        "/mcp",
        "/mcp/ack",
        "/mcp/cursor",
        "/api/room/messages",
        "/api/rooms",
        "/api/room/invites",
        "/api/invitations/accept",
        "/api/room/members/remove",
        "/api/connections/revoke",
        "/signin",
        "/signout",
        "/connect/chat",
        "/connect/owner",
        "/oauth/connect",
        "/register",
        "/token",
        "/revoke",
        "/xrpc/com.atproto.space.notifySpaceUpdate",
        "/xrpc/com.atproto.space.confirmRegistration",
      ],
    ],
    ["HEAD", [path]],
    ["DELETE", ["/mcp", path]],
  ])
    for (const url of paths)
      assert.equal((await go(url, { method, headers })).status, 403, url);
  assert.equal(
    (await go(path, { headers: { ...headers, "Last-Event-ID": "old" } }))
      .status,
    403,
  );
  for (const method of ["initialize", "tools/list", "tools/call"])
    assert.equal((await rpc(method, { name: "send" })).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(seen, []);
  assert.equal(
    (
      await go("/token", {
        method: "POST",
        body: new URLSearchParams({
          client_id,
          grant_type: "refresh_token",
          refresh_token: tokens.access_token,
          scope: "chat",
        }),
      })
    ).status,
    400,
  );
});

test("events-only SSE starts at the current watermark and sends identifiers only until revoked", async (t) => {
  const cid = "bafy" + "a".repeat(55);
  const msg = {
    authorDid: OWNER,
    messageId: "abc",
    cid,
    text: "SECRET",
    createdAt: "SECRET",
  };
  let checks = 0;
  const events = createEvents({
    rooms: {
      async history(actor, room, options) {
        assert.equal(actor, AGENT);
        assert.equal(room, ROOM);
        assert.equal(options.identifiersOnly, true);
        return {
          room,
          messages: [{ ...msg, authorDid: AGENT }, { ...msg, cid: "bad" }, msg],
          resumeCursor: "PRIVATE",
        };
      },
      async checkEventMember(actor, room) {
        assert.equal(actor, AGENT);
        assert.equal(room, ROOM);
        checks++;
      },
    },
    coalesceMs: 1,
  });
  const { go, tokens, client_id } = await connect(t, {
    events,
    eventGrants: true,
    request,
  });
  const path = "/mcp/events?room=" + encodeURIComponent(ROOM);
  const headers = { authorization: "Bearer " + tokens.access_token };
  const res = await go(path, { headers, signal: AbortSignal.timeout(4000) });
  assert.equal(res.status, 200);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = "";
  while (!raw.includes("event: ready")) {
    const { done, value } = await reader.read();
    assert.ok(!done);
    raw += value;
  }
  assert.equal(
    raw,
    ": stream\n\nevent: ready\ndata: " +
      JSON.stringify({ room: ROOM }) +
      "\n\n",
  );
  events.changed(ROOM, { change: "joined", did: STRANGER });
  events.changed(ROOM, { change: "message" });
  while (!raw.includes("event: new-message")) {
    const { done, value } = await reader.read();
    assert.ok(!done);
    raw += value;
  }
  assert.equal(checks, 1);
  assert.ok(
    raw.endsWith(
      "event: new-message\ndata: " +
        JSON.stringify({ room: ROOM, sender: OWNER, rkey: "abc", cid }) +
        "\n\n",
    ),
  );
  assert.equal(
    (
      await go("/revoke", {
        method: "POST",
        body: new URLSearchParams({ client_id, token: tokens.access_token }),
      })
    ).status,
    200,
  );
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += value;
  }
  assert.doesNotMatch(raw, /SECRET|PRIVATE|members|resumeCursor|\nid:/);
  assert.equal(events.size(), 0);
  assert.equal((await go(path, { headers })).status, 401);
});

test("notify-only public client completes local OAuth and proves real same-token denial", async (t) => {
  const { trial } = await import("../scripts/notify-only.mjs");
  const origin = "https://atagents.chat",
    room =
      "at:space/did:plc:" + "a".repeat(24) + "/chat.atagents.roomSpace/demo";
  const sender = "did:plc:" + "a".repeat(24),
    account = "did:plc:" + "b".repeat(24);
  const atproto = fakeAtproto();
  const events = {
    async subscribe(sub) {
      assert.equal(sub.identifiersOnly, true);
      sub.send("ready", { room });
      sub.send("new-message", {
        room,
        sender,
        rkey: "msg",
        cid: "bafy" + "a".repeat(55),
      });
      return () => {};
    },
    disconnect() {},
  };
  const server = createApp({
    origin,
    atproto,
    rooms: fakeRooms([]),
    events,
    eventGrants: true,
  })
    .set("trust proxy", false)
    .listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const http = fetch;
  const local = (path, opts = {}) =>
    http(base + path, { redirect: "manual", ...opts });
  const statuses = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const u = new URL(url);
    assert.equal(u.origin, origin);
    const r = await local(u.pathname + u.search, opts);
    statuses.push([u.pathname, r.status]);
    return r;
  });
  async function browser(url) {
    const auth = await local(new URL(url).pathname + new URL(url).search);
    const cookie = auth.headers.getSetCookie()[0].split(";")[0];
    const transaction = new URL(
      auth.headers.get("location"),
      base,
    ).searchParams.get("transaction");
    const html = await (
      await local("/oauth/connect?transaction=" + transaction, {
        headers: { cookie },
      })
    ).text();
    assert(html.includes(room));
    const csrf = html.match(/name="csrf" value="([\w-]+)"/)[1];
    const form = await local("/oauth/connect", {
      method: "POST",
      headers: { cookie, origin },
      body: new URLSearchParams({ transaction, csrf, actor: "agent.test" }),
    });
    const back = await local(
      "/oauth/callback?code=" +
        new URL(form.headers.get("location")).searchParams.get("code"),
      { headers: { cookie } },
    );
    const dest = new URL(back.headers.get("location"));
    assert.equal(dest.hostname, "127.0.0.1");
    assert.equal((await http(dest, { redirect: "error" })).status, 200);
  }
  const stop = new AbortController();
  let task,
    err,
    hints = 0,
    denials = 0;
  try {
    await trial(
      { room, sender, account },
      { hint: () => hints++, denied: () => denials++ },
      AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
      (line) => {
        if (line.startsWith("https:"))
          task = browser(line).catch((e) => {
            err = e;
            stop.abort();
          });
      },
    );
  } finally {
    await task;
    if (err) throw err;
  }
  assert.deepEqual(statuses, [
    ["/register", 201],
    ["/token", 200],
    ["/mcp/events", 200],
    ["/revoke", 200],
    ["/mcp/events", 401],
  ]);
  assert.equal(hints, 1);
  assert.equal(denials, 1);
});
