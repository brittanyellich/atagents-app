import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { appOrigin } from "../src/config.js";
import { clientMetadata } from "../src/oauth.js";
import { RoomError } from "../src/rooms.js";
import {
  CLIENT_SCOPE,
  OWNER_SETUP,
  PARTICIPANT,
  SIGN_IN,
} from "../src/scopes.js";

const ALICE = "did:plc:alice";

// Stands in for the PDS: records each authorization and completes the
// callback for whichever account the test says approved it.
function fakeAtproto({ approver = () => ALICE } = {}) {
  const requests = new Map();
  return {
    requests,
    clientMetadata: { client_id: "test" },
    resolve: async (actor) =>
      actor === "alice.test"
        ? { did: ALICE, handle: "alice.test", pds: "https://pds.test" }
        : undefined,
    async authorize(actor, request) {
      if (actor === "bad") throw new Error("bad handle");
      const code = "code-" + requests.size;
      requests.set(code, { actor, ...request });
      return new URL("https://pds.test/authorize?code=" + code);
    },
    async callback(params, acceptsState) {
      const request = requests.get(params.get("code"));
      if (!request || !(await acceptsState(request.state)))
        throw new Error("Sign-in expired.");
      return {
        did: approver(request),
        purpose: request.purpose,
        scope: request.scope,
      };
    },
  };
}

async function serve(t, atproto = fakeAtproto(), rooms, events) {
  const origin = "http://127.0.0.1";
  const server = createApp({ origin, atproto, rooms, events }).listen(
    0,
    "127.0.0.1",
  );
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = new Map();
  async function request(path, { form, json, cookie = true, ...init } = {}) {
    const response = await fetch(base + path, {
      redirect: "manual",
      ...init,
      ...(form && {
        method: "POST",
        body: new URLSearchParams(form),
      }),
      ...(json && { method: "POST", body: JSON.stringify(json) }),
      headers: {
        ...init.headers,
        ...(json && { "Content-Type": "application/json" }),
        ...(init.method === "POST" || form || json ? { Origin: origin } : {}),
        ...(cookie && jar.size
          ? {
              Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
            }
          : {}),
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const [name, value] = pair.split("=");
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return response;
  }
  async function authorize(path, form) {
    const start = await request(path, { form });
    assert.equal(start.status, 303);
    const code = new URL(start.headers.get("location")).searchParams.get(
      "code",
    );
    return request("/oauth/callback?code=" + code);
  }
  return { atproto, request, authorize, jar };
}

test("health and landing page respond", async (t) => {
  const { request } = await serve(t);
  assert.equal((await request("/health")).status, 204);
  assert.match(await (await request("/")).text(), /atagents\.chat/);
  assert.equal((await request("/nope")).status, 404);
});

test("sign-in requests identity only and creates a browser session", async (t) => {
  const { atproto, request, authorize } = await serve(t);
  assert.equal((await request("/api/session")).status, 401);
  const done = await authorize("/signin", { handle: "@alice.test" });
  assert.equal(done.status, 303);
  const [signin] = atproto.requests.values();
  assert.deepEqual(
    [signin.actor, signin.purpose, signin.scope],
    ["alice.test", "signin", SIGN_IN],
  );
  assert.deepEqual(await (await request("/api/session")).json(), {
    did: ALICE,
  });
  assert.equal((await request("/signout", { method: "POST" })).status, 204);
  assert.equal((await request("/api/session")).status, 401);
});

test("callback needs the browser that started it", async (t) => {
  const { request, jar } = await serve(t);
  const start = await request("/signin", { form: { handle: "alice.test" } });
  const code = new URL(start.headers.get("location")).searchParams.get("code");
  jar.clear();
  const done = await request("/oauth/callback?code=" + code);
  assert.equal(done.status, 400);
  assert.equal((await request("/api/session")).status, 401);
});

test("a state is single use", async (t) => {
  const { request } = await serve(t);
  const start = await request("/signin", { form: { handle: "alice.test" } });
  const code = new URL(start.headers.get("location")).searchParams.get("code");
  const binding = start.headers
    .getSetCookie()
    .find((c) => c.startsWith("oauth="));
  assert.equal((await request("/oauth/callback?code=" + code)).status, 303);
  const replay = await fetch(
    new URL("/oauth/callback?code=" + code, start.url),
    { redirect: "manual", headers: { Cookie: binding.split(";")[0] } },
  );
  assert.equal(replay.status, 400);
});

test("owner and chat grants need a session and request their own scopes", async (t) => {
  const { atproto, request, authorize } = await serve(t);
  assert.equal(
    (await request("/connect/owner", { method: "POST" })).status,
    401,
  );
  await authorize("/signin", { handle: "alice.test" });
  assert.equal((await authorize("/connect/owner", {})).status, 303);
  assert.equal((await authorize("/connect/chat", {})).status, 303);
  const [, owner, participant] = atproto.requests.values();
  assert.deepEqual(
    [owner.actor, owner.purpose, owner.scope],
    [ALICE, "owner", OWNER_SETUP],
  );
  assert.deepEqual(
    [participant.actor, participant.purpose, participant.scope],
    [ALICE, "participant", PARTICIPANT],
  );
});

test("a grant approved by another account is refused", async (t) => {
  let approver = () => ALICE;
  const { authorize } = await serve(
    t,
    fakeAtproto({ approver: (r) => approver(r) }),
  );
  await authorize("/signin", { handle: "alice.test" });
  approver = () => "did:plc:mallory";
  assert.equal((await authorize("/connect/owner", {})).status, 403);
});

test("cross-site posts are rejected", async (t) => {
  const { request } = await serve(t);
  const health = await request("/health");
  const foreign = await fetch(new URL("/signin", health.url), {
    method: "POST",
    redirect: "manual",
    headers: {
      Origin: "https://evil.test",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "handle=alice.test",
  });
  assert.equal(foreign.status, 403);
});

test("resolve returns the verified PDS for a handle", async (t) => {
  const { request } = await serve(t);
  assert.deepEqual(
    await (await request("/api/resolve?actor=alice.test")).json(),
    {
      did: ALICE,
      handle: "alice.test",
      pds: "https://pds.test",
    },
  );
  assert.equal((await request("/api/resolve?actor=nobody.test")).status, 404);
});

test("client metadata is a confidential web client on the canonical origin", () => {
  const metadata = clientMetadata("https://atagents.chat", {
    confidential: true,
  });
  assert.equal(
    metadata.client_id,
    "https://atagents.chat/oauth-client-metadata.json",
  );
  assert.deepEqual(metadata.redirect_uris, [
    "https://atagents.chat/oauth/callback",
  ]);
  assert.equal(metadata.jwks_uri, "https://atagents.chat/oauth/jwks.json");
  assert.equal(metadata.token_endpoint_auth_method, "private_key_jwt");
  assert.equal(metadata.scope, CLIENT_SCOPE);
  const local = clientMetadata("http://127.0.0.1:3000", {
    confidential: false,
  });
  assert.match(local.client_id, /^http:\/\/localhost\?/);
  assert.equal(local.token_endpoint_auth_method, "none");
});

test("origin must be canonical HTTPS or loopback HTTP", () => {
  assert.equal(appOrigin("https://atagents.chat"), "https://atagents.chat");
  assert.throws(() => appOrigin("http://atagents.chat"));
  assert.throws(() => appOrigin("https://atagents.chat/path"));
});

test("room routes act as the signed-in account and map room errors", async (t) => {
  const calls = [];
  const rooms = {
    async list(did) {
      calls.push(["list", did]);
      return ["at:space/did:plc:o/chat.atagents.roomSpace/a"];
    },
    async send(did, room, input) {
      calls.push(["send", did, room, input.messageId]);
      throw new RoomError("NotMember", "no");
    },
    async history(did, room, options) {
      calls.push(["history", did, room, options.cursor]);
      return { room, messages: [] };
    },
  };
  const { request, authorize } = await serve(t, fakeAtproto(), rooms);
  assert.equal((await request("/api/rooms")).status, 401);
  await authorize("/signin", { handle: "alice.test" });
  assert.deepEqual(await (await request("/api/rooms")).json(), {
    rooms: ["at:space/did:plc:o/chat.atagents.roomSpace/a"],
  });
  const sent = await request("/api/room/messages", {
    json: { room: "r", messageId: "m1", text: "hi", did: "did:plc:evil" },
  });
  assert.equal(sent.status, 403);
  assert.equal((await sent.json()).error, "NotMember");
  await request("/api/room/history?room=r&cursor=");
  assert.deepEqual(calls, [
    ["list", ALICE],
    ["send", ALICE, "r", "m1"],
    ["history", ALICE, "r", ""],
  ]);
});

test("room errors reach the browser with a message, never a bare 500", async (t) => {
  let failure;
  const rooms = {
    async create() {
      throw failure;
    },
  };
  const { request, authorize } = await serve(t, fakeAtproto(), rooms);
  await authorize("/signin", { handle: "alice.test" });
  const create = () => request("/api/rooms", { json: { name: "Room" } });

  failure = new RoomError("GrantRequired", "Connect to chat first.");
  let response = await create();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    error: "GrantRequired",
    message: "Connect to chat first.",
  });

  failure = new RoomError("PdsRejected", "Your PDS didn't create the room: no");
  response = await create();
  assert.equal(response.status, 422);
  assert.equal((await response.json()).message, failure.message);

  failure = new Error("Session storage unavailable.");
  t.mock.method(console, "error", () => {});
  response = await create();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "InternalError",
    message: "Something went wrong on atagents.chat. Try again.",
  });
});

const SECRET =
  "eyJhbGciOiJFUzI1NiJ9.SECRET-token did:plc:secretowner at:space/did:plc:secretowner/x/y https://pds.secret/?code=SECRET";

test("a failed callback logs and shows only fixed values", async (t) => {
  const lines = [];
  t.mock.method(console, "warn", (line) => lines.push(String(line)));
  t.mock.method(console, "error", (...args) => lines.push(args.join(" ")));
  process.env.DEBUG_OAUTH = "1";
  t.after(() => delete process.env.DEBUG_OAUTH);
  const throwing = [
    Object.assign(new Error(SECRET), {
      reason: "issuer",
      detail: { issuerError: SECRET, extra: SECRET, missingCount: SECRET },
    }),
    Object.assign(new Error(SECRET), {
      reason: "exchange",
      detail: { cause: SECRET },
    }),
    Object.assign(new Error(SECRET), { reason: SECRET, detail: { x: SECRET } }),
    new Error(SECRET),
  ];
  for (const error of throwing) {
    const atproto = {
      ...fakeAtproto(),
      async callback() {
        throw error;
      },
    };
    const { request } = await serve(t, atproto);
    const q = new URLSearchParams({
      code: SECRET,
      state: SECRET,
      error: SECRET,
    });
    for (const accept of ["text/html", "application/json"]) {
      const response = await request("/oauth/callback?" + q, {
        headers: { accept },
      });
      assert.equal(response.status, 400);
      assert.ok(!(await response.text()).includes("SECRET"));
    }
  }
  assert.ok(lines.length >= 8);
  for (const line of lines) {
    assert.ok(!line.includes("SECRET"), line);
    assert.ok(!line.includes("did:plc"), line);
  }
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    parsed.map((l) => [l.reason, l.issuerError, l.cause]).slice(0, 8),
    [
      ["issuer", "other", null],
      ["issuer", "other", null],
      ["exchange", null, "other"],
      ["exchange", null, "other"],
      ["unknown", null, null],
      ["unknown", null, null],
      ["unknown", null, null],
      ["unknown", null, null],
    ],
  );
});

test("Chat serves its theme marks, favicons and home screen icons", async (t) => {
  const { request } = await serve(t);
  const html = await (await request("/")).text();
  for (const path of [
    "/mark.svg",
    "/mark-light.svg",
    "/favicon.ico",
    "/favicon.svg",
    "/apple-touch-icon.png",
    "/manifest.webmanifest",
  ]) {
    assert.ok(html.includes('"' + path + '"'));
    assert.equal((await request(path)).status, 200);
  }
  const { icons } = await (await request("/manifest.webmanifest")).json();
  assert.ok(icons.some((icon) => icon.purpose === "maskable"));
  for (const icon of icons) {
    const res = await request(icon.src);
    assert.equal(res.headers.get("content-type"), icon.type);
    const png = Buffer.from(await res.arrayBuffer());
    assert.equal(png.readUInt32BE(16) + "x" + png.readUInt32BE(20), icon.sizes);
  }
});

test("the browser event stream is the signed-in account's; Last-Event-ID resumes", async (t) => {
  const seen = [];
  const events = {
    async subscribe(sub) {
      seen.push([sub.actor, sub.room, sub.cursor, sub.agent, sub.all]);
      sub.send("ready", { room: sub.room, resumeCursor: "c2" }, "c2");
      sub.close();
      return () => {};
    },
  };
  const { request, authorize } = await serve(t, fakeAtproto(), {}, events);
  assert.equal((await request("/api/room/events?room=r")).status, 401);
  await authorize("/signin", { handle: "alice.test" });
  const res = await request("/api/room/events?room=r&all=0&cursor=old", {
    headers: { "Last-Event-ID": "c1" },
  });
  assert.equal(res.status, 200);
  assert.equal(
    await res.text(),
    ': stream\n\nid: c2\nevent: ready\ndata: {"room":"r","resumeCursor":"c2"}\n\n',
  );
  assert.deepEqual(seen, [[ALICE, "r", "c1", false, false]]);
});

test("a refused subscription answers paused and ends", async (t) => {
  const events = {
    async subscribe() {
      throw new RoomError("TooManyStreams", "Too many open streams.");
    },
  };
  const { request, authorize } = await serve(t, fakeAtproto(), {}, events);
  await authorize("/signin", { handle: "alice.test" });
  const body = await (await request("/api/room/events?room=r")).text();
  assert.match(body, /event: paused\ndata: \{"code":"TooManyStreams"/);
});

test("the authority's confirmRegistration and notifySpaceUpdate need the room's token", async (t) => {
  const got = [];
  const events = {
    confirm: (body) => (body.token === "good" ? body.challenge : undefined),
    update: (body) => (got.push(body), body.token === "good"),
  };
  const { request } = await serve(t, fakeAtproto(), {}, events);
  const post = (nsid, json) =>
    request("/xrpc/com.atproto.space." + nsid, {
      method: "POST",
      body: JSON.stringify(json),
      headers: { "Content-Type": "application/json" },
      cookie: false,
    });
  const ok = await post("confirmRegistration", {
    space: "s",
    token: "good",
    challenge: "ch",
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { challenge: "ch" });
  assert.equal(
    (
      await post("confirmRegistration", {
        space: "s",
        token: "bad",
        challenge: "ch",
      })
    ).status,
    400,
  );
  assert.equal(
    (await post("notifySpaceUpdate", { space: "s", token: "good", update: {} }))
      .status,
    200,
  );
  assert.equal(
    (await post("notifySpaceUpdate", { space: "s", token: "bad", update: {} }))
      .status,
    400,
  );
  assert.equal(got.length, 2);
});

test("/llms.txt tells agents the MCP URL, sign-in, first call and rules", async (t) => {
  const { request } = await serve(t);
  const res = await request("/llms.txt", { cookie: false });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  const text = await res.text();
  for (const needle of [
    "http://127.0.0.1/mcp",
    "/.well-known/oauth-protected-resource",
    "Dynamic Client Registration",
    "`chat`",
    "list_invitations",
    "Never re-post after a timeout",
    "current members may read or post",
  ])
    assert.ok(text.includes(needle), needle);
});
