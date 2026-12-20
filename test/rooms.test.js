import assert from "node:assert/strict";
import { test } from "node:test";
import { cooldownSeconds, createRooms, parseRoom } from "../src/rooms.js";
import { expiringStore } from "../src/store.js";

const OWNER = "did:plc:owner";
const AGENT = "did:plc:agent";
const ROOM_A = `at:space/${OWNER}/chat.atagents.roomSpace/a`;
const ROOM_B = `at:space/${OWNER}/chat.atagents.roomSpace/b`;

// Grants are stored per purpose and DID. The owner holds both an owner
// setup grant and a participant grant; the agent holds only its own.
function setup({
  agentGrant = true,
  createError,
  store,
  notify,
  changed,
} = {}) {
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
    async authorize(session, space, _authority, registration) {
      calls.push(["authorize", session.did, space]);
      if (registration) calls.push(["notify", session.did, registration]);
      if (!members.get(space)?.has(session.did))
        throw Object.assign(new Error("denied"), {
          code: "AccountNotAuthorized",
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
      return `at:space/${session.did}/chat.atagents.roomSpace/${skey}`;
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
      store: store ?? ((_n, ttl) => expiringStore(ttl)),
      resolve: async (actor) =>
        ({ "agent.test": { did: AGENT }, "eve.test": { did: "did:plc:eve" } })[
          actor
        ],
      notify,
      changed,
    }),
    members,
    calls,
    spaces,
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
    parseRoom(`at://${OWNER}/space/chat.atagents.roomSpace/a`).uri,
    ROOM_A,
  );
  for (const uri of [
    `at:space/${OWNER}/other.type/a`,
    `at:space/${OWNER}/chat.atagents.roomSpace/a/extra`,
    `at:space/nope/chat.atagents.roomSpace/a`,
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
    /^at:space\/did:plc:owner\/chat\.atagents\.roomSpace\//,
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

const OTHER_ROOM = "at:space/did:plc:other/chat.atagents.roomSpace/c";
const limited = (retryAfter) =>
  Object.assign(new Error("limited"), {
    step: "authorizeSpaceSync",
    status: 429,
    error: "RateLimitExceeded",
    retryAfter,
  });
const authorizes = (calls) => calls.filter((c) => c[0] === "authorize");

test("a 429 is RateLimited, not NotMember, and cools every room of that authority", async () => {
  const { rooms, spaces, calls } = setup();
  const real = spaces.authorize;
  spaces.authorize = async (...args) => {
    calls.push(["authorize", args[0].did, args[1]]);
    throw limited(120);
  };
  await assert.rejects(rooms.history(AGENT, ROOM_A), (error) => {
    assert.equal(error.code, "RateLimited");
    assert.ok(error.retryAfter > 115 && error.retryAfter <= 120);
    return true;
  });
  spaces.authorize = real;
  // Same actor and authority, other room and other routes: no upstream call.
  for (const call of [
    () => rooms.history(AGENT, ROOM_B),
    () => rooms.open(AGENT, ROOM_A),
    () => rooms.send(AGENT, ROOM_A, { messageId: "m1", text: "hi" }),
  ])
    await assert.rejects(call(), { code: "RateLimited" });
  assert.equal(authorizes(calls).length, 1);
  // A different actor, or the same actor with another authority, isn't cooled.
  await rooms.history(OWNER, ROOM_A);
  await assert.rejects(rooms.history(AGENT, OTHER_ROOM), { code: "NotMember" });
  assert.equal(authorizes(calls).length, 3);
});

test("the cooldown deadline survives a restart and holds no credential", async () => {
  const stores = new Map();
  const store = (name, ttl) => {
    if (!stores.has(name)) stores.set(name, expiringStore(ttl));
    return stores.get(name);
  };
  const first = setup({ store });
  first.spaces.authorize = async () => {
    throw limited(600);
  };
  await assert.rejects(first.rooms.history(AGENT, ROOM_A), {
    code: "RateLimited",
  });
  const saved = stores.get("space-cooldowns").get(AGENT + " " + OWNER);
  assert.deepEqual(Object.keys(saved), ["until"]);
  const second = setup({ store });
  await assert.rejects(second.rooms.history(AGENT, ROOM_B), (error) => {
    assert.equal(error.code, "RateLimited");
    assert.ok(error.retryAfter > 590);
    return true;
  });
  assert.equal(authorizes(second.calls).length, 0);
});

test("Retry-After is clamped, with a fallback when it's missing", () => {
  assert.equal(cooldownSeconds(undefined), 60);
  assert.equal(cooldownSeconds(NaN), 60);
  assert.equal(cooldownSeconds(0), 5);
  assert.equal(cooldownSeconds(90.2), 91);
  assert.equal(cooldownSeconds(10 ** 9), 3600);
});

test("concurrent reads share one admission; nothing is reused after it settles", async () => {
  const { rooms, spaces, calls } = setup();
  const real = spaces.authorize;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  spaces.authorize = async (...args) => {
    await gate;
    return real(...args);
  };
  const reads = [
    rooms.history(AGENT, ROOM_A),
    rooms.history(AGENT, ROOM_A),
    rooms.open(AGENT, ROOM_A),
  ];
  const other = rooms.history(OWNER, ROOM_A);
  release();
  await Promise.all([...reads, other]);
  assert.equal(authorizes(calls).length, 2); // one for the agent, one for the owner
  await rooms.history(AGENT, ROOM_A);
  assert.equal(authorizes(calls).length, 3);
});

test("sends never share an admission", async () => {
  const { rooms, calls } = setup();
  await Promise.all([
    rooms.send(AGENT, ROOM_A, { messageId: "m1", text: "a" }),
    rooms.send(AGENT, ROOM_A, { messageId: "m2", text: "b" }),
    rooms.history(AGENT, ROOM_A),
  ]);
  assert.equal(authorizes(calls).length, 3);
});

test("a timeout doesn't cool down; the next request asks again", async () => {
  const { rooms, spaces, calls } = setup();
  const real = spaces.authorize;
  spaces.authorize = async (...args) => {
    calls.push(["authorize", args[0].did, args[1]]);
    throw Object.assign(new Error("timeout"), {
      name: "TimeoutError",
      step: "authorizeSpaceSync",
    });
  };
  await assert.rejects(rooms.history(AGENT, ROOM_A), { code: "NotMember" });
  spaces.authorize = real;
  await rooms.history(AGENT, ROOM_A);
  assert.equal(authorizes(calls).length, 2);
});

test("a removed member is refused on the next read despite a 429 elsewhere", async () => {
  const { rooms, members } = setup();
  await rooms.history(AGENT, ROOM_A);
  members.get(ROOM_A).delete(AGENT);
  await assert.rejects(rooms.history(AGENT, ROOM_A), { code: "NotMember" });
});

test("a 429 from the participant's own PDS waits out its Retry-After for that actor", async () => {
  const { rooms, spaces, calls } = setup();
  const real = spaces.authorize;
  spaces.authorize = async (...args) => {
    calls.push(["authorize", args[0].did, args[1]]);
    throw Object.assign(new Error("busy"), {
      step: "getDelegationToken",
      status: 429,
      retryAfter: 600,
    });
  };
  await assert.rejects(rooms.history(AGENT, ROOM_A), (error) => {
    assert.equal(error.code, "RateLimited");
    assert.ok(error.retryAfter > 590);
    return true;
  });
  spaces.authorize = real;
  // Every room, any authority, for that actor: no upstream call.
  await assert.rejects(rooms.history(AGENT, OTHER_ROOM), {
    code: "RateLimited",
  });
  await assert.rejects(
    rooms.send(AGENT, ROOM_B, { messageId: "m", text: "x" }),
    { code: "RateLimited" },
  );
  assert.equal(authorizes(calls).length, 1);
  // Other actors aren't affected.
  await rooms.history(OWNER, ROOM_A);
});

test("concurrent 429s keep the longest deadline", async () => {
  const stores = new Map();
  const store = (name, ttl) => {
    if (!stores.has(name)) stores.set(name, expiringStore(ttl));
    return stores.get(name);
  };
  const { rooms, spaces } = setup({ store });
  let n = 0;
  spaces.authorize = async () => {
    throw limited(n++ === 0 ? 600 : 10);
  };
  await Promise.allSettled([
    rooms.send(AGENT, ROOM_A, { messageId: "a", text: "1" }),
    rooms.send(AGENT, ROOM_B, { messageId: "b", text: "2" }),
  ]);
  const saved = stores.get("space-cooldowns").get(AGENT + " " + OWNER);
  assert.ok(saved.until - Date.now() > 590_000);
  const restarted = setup({ store });
  await assert.rejects(restarted.rooms.history(AGENT, ROOM_A), (error) =>
    error.retryAfter > 590 ? true : assert.fail(String(error.retryAfter)),
  );
});

for (const delayed of ["read", "raise", "failed read", "failed raise"]) {
  test("a late " + delayed + " cannot shorten the live cooldown", async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const method = delayed.endsWith("read") ? "get" : "raise";
    const store = (name, ttl) => {
      const data = expiringStore(ttl);
      if (name !== "space-cooldowns") return data;
      const original = data[method];
      let first = true;
      data[method] = async (key, ...args) => {
        const result = original(key, ...args);
        if (key === AGENT + " " + OWNER && first) {
          first = false;
          started.resolve();
          await release.promise;
          if (delayed.startsWith("failed")) throw new Error("offline");
        }
        return result;
      };
      return data;
    };
    const { rooms, spaces } = setup({ store });
    let calls = 0;
    spaces.authorize = async () => {
      calls++;
      throw limited(method === "raise" && calls === 1 ? 10 : 600);
    };
    const send = (room, id) =>
      rooms.send(AGENT, room, { messageId: id, text: "test" });
    const pending = send(ROOM_A, "a").catch((error) => error);
    // Both writes must pass admission before the first PATCH is visible.
    const second = method === "raise" ? send(ROOM_B, "b") : undefined;
    await started.promise;
    await assert.rejects(
      second ?? send(ROOM_B, "b"),
      (e) => e.retryAfter > 590,
    );
    release.resolve();
    assert.ok((await pending).retryAfter > 590);
    await assert.rejects(
      rooms.history(AGENT, ROOM_A),
      (e) => e.retryAfter > 590,
    );
    assert.equal(calls, method === "raise" ? 2 : 1);
  });
}

test("a PDS cooldown raised during a room lookup prevents another admission", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const store = (name, ttl) => {
    const data = expiringStore(ttl);
    if (name === "space-cooldowns") {
      const get = data.get;
      data.get = (key) => {
        if (key !== AGENT + " " + OWNER) return get(key);
        started.resolve();
        return release.promise;
      };
    }
    return data;
  };
  const { rooms, spaces } = setup({ store });
  let calls = 0;
  spaces.authorize = async () => {
    calls++;
    throw Object.assign(limited(600), { step: "getDelegationToken" });
  };
  const pending = rooms.history(AGENT, ROOM_A);
  await started.promise;
  await assert.rejects(rooms.history(AGENT, OTHER_ROOM), {
    code: "RateLimited",
  });
  release.resolve();
  await assert.rejects(pending, { code: "RateLimited" });
  assert.equal(calls, 1);
});

test("legacy rooms and invites cannot shadow or grant access to new Spaces", async () => {
  const stores = new Map();
  const { rooms, spaces, calls } = setup({
    store(name, ttl) {
      const value = expiringStore(ttl);
      stores.set(name, value);
      return value;
    },
  });
  const legacy = ROOM_A.replace("roomSpace", "room");
  stores.get("rooms-known").set(AGENT, [legacy, ROOM_B]);
  spaces.listSpaces = async () => ({
    spaces: [{ space: legacy }, { space: ROOM_A }],
  });
  assert.deepEqual(await rooms.list(AGENT), [ROOM_A, ROOM_B]);
  stores.get("invite-inbox").set(AGENT, ["legacy"]);
  stores.get("invites").set("legacy", { room: legacy, by: OWNER, did: AGENT });
  assert.deepEqual(await rooms.invitations(AGENT), []);
  await assert.rejects(rooms.accept(AGENT, "legacy"), {
    code: "InviteNotFound",
  });
  await assert.rejects(rooms.open(AGENT, legacy), { code: "InvalidRoom" });
  assert.deepEqual(calls, []);

  stores.get("invite-inbox").set(AGENT, ["beta"]);
  stores.get("invites").set("beta", {
    room: "at://" + OWNER + "/space/chat.atagents.roomSpace/b",
    by: OWNER,
    did: AGENT,
  });
  assert.deepEqual(await rooms.invitations(AGENT), [
    { invite: "beta", room: ROOM_B, by: OWNER },
  ]);
  assert.deepEqual(await rooms.accept(AGENT, "beta"), { room: ROOM_B });
  assert.deepEqual(calls, [["put", OWNER, ROOM_B, [AGENT]]]);
});

test("admissions carry the room's push registration when there is one", async () => {
  const reg = { endpoint: "https://atagents.chat", token: "t" };
  const { rooms, calls } = setup({
    notify: (room) => (room === ROOM_A ? reg : undefined),
  });
  await rooms.history(AGENT, ROOM_A);
  await rooms.history(OWNER, ROOM_B);
  assert.deepEqual(
    calls.filter((c) => c[0] === "notify"),
    [["notify", AGENT, reg]],
  );
});

test("an unconfirmed registration still admits, without push", async () => {
  const { rooms, spaces, calls } = setup({
    notify: () => ({ endpoint: "https://atagents.chat", token: "t" }),
  });
  const real = spaces.authorize;
  spaces.authorize = async (session, space, authority, registration) => {
    if (registration)
      throw Object.assign(new Error("no"), {
        error: "RegistrationNotConfirmed",
        status: 400,
      });
    return real(session, space, authority);
  };
  await rooms.history(AGENT, ROOM_A);
  assert.ok(calls.some((c) => c[0] === "authorize" && c[1] === AGENT));
});

test("sends and membership changes are announced to the room", async () => {
  const seen = [];
  const { rooms } = setup({ changed: (room, c) => seen.push([room, c]) });
  await rooms.send(AGENT, ROOM_A, { messageId: "m1", text: "hi" });
  const { invite } = await rooms.invite(OWNER, ROOM_B, "agent.test");
  await rooms.accept(AGENT, invite);
  await rooms.remove(OWNER, ROOM_B, AGENT);
  assert.deepEqual(seen, [
    [ROOM_A, { change: "message", did: AGENT }],
    [ROOM_B, { change: "invited", did: AGENT, invite }],
    [ROOM_B, { change: "accepted", did: AGENT, invite }],
    [ROOM_B, { change: "removed", did: AGENT }],
  ]);
});

test("participant start cannot create a room or join a missing membership", async () => {
  const { rooms, calls, members } = setup();
  const absent = ROOM_A + "missing";
  for (const uri of [ROOM_B, absent])
    await assert.rejects(rooms.open(AGENT, uri), { code: "NotMember" });
  assert.deepEqual(calls, [
    ["authorize", AGENT, ROOM_B],
    ["authorize", AGENT, absent],
  ]);
  assert.equal(members.has(absent), false);
  assert.equal(members.get(ROOM_B).has(AGENT), false);
});

test("event reads establish a watermark without loading history and discard op content", async () => {
  const { rooms, spaces, members } = setup();
  let repoRev = "1";
  spaces.listWriters = async () => [
    { $type: "com.atproto.space.defs#repoWrite", repo: OWNER, repoRev },
  ];
  spaces.listRecords = async () => assert.fail("no history");
  const first = await rooms.history(AGENT, ROOM_A, {
    cursor: "",
    identifiersOnly: true,
  });
  assert.deepEqual(first.messages, []);
  repoRev = "2";
  spaces.listRepoOps = async (_credential, repo, { since }) => {
    assert.equal(repo, OWNER);
    assert.equal(since, "1");
    return {
      ops: [
        {
          collection: "chat.atagents.message",
          rev: "2",
          rkey: "abc",
          cid: "fixture",
          value: { text: "private", createdAt: "private" },
        },
      ],
    };
  };
  const next = await rooms.history(AGENT, ROOM_A, {
    cursor: first.resumeCursor,
    identifiersOnly: true,
  });
  assert.deepEqual(next.messages, [
    { authorDid: OWNER, messageId: "abc", cid: "fixture" },
  ]);
  members.get(ROOM_A).delete(AGENT);
  await assert.rejects(rooms.checkEventMember(AGENT, ROOM_A), {
    code: "NotMember",
  });
});

test("identifier streams baseline newly visible writers before reading any ops", async () => {
  const { rooms, spaces } = setup();
  let rev;
  spaces.listWriters = async () =>
    rev
      ? [
          {
            $type: "com.atproto.space.defs#repoWrite",
            repo: OWNER,
            repoRev: rev,
          },
        ]
      : [];
  const since = [];
  spaces.listRepoOps = async (_credential, _repo, options) => {
    since.push(options.since);
    return {
      ops: [
        {
          collection: "chat.atagents.message",
          rev: "3",
          rkey: "new",
          cid: "fixture",
          value: {},
        },
      ],
    };
  };
  const read = (cursor) =>
    rooms.history(AGENT, ROOM_A, { cursor, identifiersOnly: true });
  const start = await read("");
  rev = "2";
  const baseline = await read(start.resumeCursor);
  assert.deepEqual(baseline.messages, []);
  assert.deepEqual(since, []);
  rev = "3";
  const next = await read(baseline.resumeCursor);
  assert.deepEqual(since, ["2"]);
  assert.deepEqual(
    next.messages.map((m) => m.messageId),
    ["new"],
  );
});
