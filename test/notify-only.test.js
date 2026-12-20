import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket } from "node:net";
import {
  trial,
  reserve,
  callbackCode,
  checkLaunch,
} from "../scripts/notify-only.mjs";

const sender = "did:plc:" + "a".repeat(24),
  account = "did:plc:" + "b".repeat(24);
const room = "at:space/" + sender + "/chat.atagents.roomSpace/demo";
const token = "evt." + "z".repeat(43),
  client_id = "k".repeat(43);
const cid = "bafy" + "a".repeat(55);
const msg = { sender, room, rkey: "abc", cid };
const event = (name, data) =>
  "event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n";
const ready = event("ready", { room }),
  hint = event("new-message", msg);
const normal =
  ready + event("new-message", { ...msg, sender: account }) + hint + hint;
async function run(
  t,
  {
    grant = {},
    frames = normal,
    status = 401,
    stop = false,
    success = false,
  } = {},
) {
  const paths = [],
    output = [],
    claims = [];
  const controller = new AbortController();
  const real = fetch,
    connect = Socket.prototype.connect;
  // Only the simulated browser can use a real socket, to the loopback callback.
  t.mock.method(Socket.prototype, "connect", function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    assert.equal(options.host, "127.0.0.1");
    return connect.apply(this, args);
  });
  let callback,
    challenge,
    redirect,
    denied = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://atagents.chat");
    assert.equal(init.redirect, "error");
    paths.push(u.pathname);
    if (u.pathname === "/register") {
      const meta = JSON.parse(init.body);
      assert.deepEqual(meta.grant_types, ["authorization_code"]);
      assert.equal(meta.scope, "chat:events");
      assert.equal(meta.token_endpoint_auth_method, "none");
      redirect = meta.redirect_uris[0];
      assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/cb$/);
      return Response.json({ ...meta, client_id }, { status: 201 });
    }
    if (u.pathname === "/token") {
      assert.equal(init.body.get("redirect_uri"), redirect);
      assert.equal(init.body.get("client_id"), client_id);
      assert.equal(
        createHash("sha256")
          .update(init.body.get("code_verifier"))
          .digest("base64url"),
        challenge,
      );
      return Response.json({
        token_type: "Bearer",
        access_token: token,
        scope: "chat:events",
        expires_in: 1800,
        ...grant,
      });
    }
    if (u.pathname === "/revoke") {
      assert.equal(init.body.get("token"), token);
      assert.equal(init.body.get("client_id"), client_id);
      return new Response(null);
    }
    assert.equal(u.pathname, "/mcp/events");
    assert.deepEqual([...u.searchParams], [["room", room]]);
    assert.deepEqual(init.headers, { Authorization: "Bearer " + token });
    if (paths.includes("/revoke")) return new Response(null, { status });
    return new Response(frames, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const display = (line) => {
    if (line.startsWith("https:")) {
      const u = new URL(line),
        p = u.searchParams;
      assert.equal(u.origin + u.pathname, "https://atagents.chat/authorize");
      assert.equal(p.get("room"), room);
      assert.equal(p.get("scope"), "chat:events");
      assert.equal(p.get("code_challenge_method"), "S256");
      challenge = p.get("code_challenge");
      callback = real(
        redirect + "?state=" + p.get("state") + "&code=evt." + "d".repeat(43),
        { redirect: "error" },
      ).then((r) => r.text());
      return;
    }
    output.push(line);
    if (stop && line.startsWith("Ready")) controller.abort();
  };
  const task = trial(
    { room, sender, account },
    { hint: (d) => claims.push(d), denied: () => denied++ },
    controller.signal,
    display,
  );
  if (success) await task;
  else await assert.rejects(task);
  await callback;
  assert(!JSON.stringify(output).includes(token));
  assert(!JSON.stringify(output).includes("SECRET"));
  return { paths, claims, denied, output };
}
test("network intercept: one hint, same-bearer denial, no tools or dispatch", async (t) => {
  const { paths, claims, denied, output } = await run(t, { success: true });
  assert.deepEqual(paths, [
    "/register",
    "/token",
    "/mcp/events",
    "/revoke",
    "/mcp/events",
  ]);
  assert.equal(denied, 1);
  assert.equal(claims.length, 1);
  assert.equal(output.filter((x) => x.startsWith("Hint")).length, 1);
});
for (const grant of [
  { scope: "chat" },
  { refresh_token: null },
  { expires_in: 1801 },
  { expires_in: 0 },
  { token_type: "Other" },
]) {
  test(
    "invalid grant is revoked without subscription " + JSON.stringify(grant),
    async (t) => {
      const { paths, denied } = await run(t, { grant });
      assert.deepEqual(paths, ["/register", "/token", "/revoke"]);
      assert.equal(denied, 0);
    },
  );
}
for (const status of [200, 403, 500])
  test("inconclusive denial " + status, async (t) => {
    assert.equal((await run(t, { status })).denied, 0);
  });
for (const [name, frames] of Object.entries({
  early: hint,
  wrong: ready + event("new-message", { ...msg, room: room + "x" }),
  content: ready + event("new-message", { ...msg, text: "SECRET" }),
  other: ready + event("new-message", { ...msg, sender: account }),
  closed: "",
})) {
  test("stop without a hint: " + name, async (t) => {
    const { claims, paths, denied } = await run(t, { frames });
    assert.equal(claims.length, 0);
    assert(paths.includes("/revoke"));
    if (!frames.startsWith(ready)) assert.equal(denied, 0);
  });
}
test("callback pins method, host, path, state and event code", () => {
  const host = "127.0.0.1:3456",
    redirect = "http://" + host + "/cb",
    url = "/cb?state=a&code=evt." + "x".repeat(43);
  for (const args of [
    ["POST", host, url],
    ["GET", "localhost", url],
    ["GET", host, url + "&state=a"],
    ["GET", host, url.replace("state=a", "state=b")],
    ["GET", host, url.replace("evt.", "")],
    ["GET", host, "/" + url],
  ])
    assert.throws(() => callbackCode(...args, redirect, "a"));
});
test("disk claim survives restart, symlinks and sidecars refuse", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "notify-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = () => mkdtempSync(join(root, "run-"));
  const base = dir(),
    file = join(base, "once.sqlite");
  const db = reserve(base);
  db.hint("hash");
  db.denied();
  db.close();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => reserve(base));
  symlinkSync(dir(), join(root, "alias"));
  assert.throws(() => reserve(join(root, "alias")));
  for (const suffix of ["", "-wal", "-shm"]) {
    const d = dir();
    symlinkSync(file, join(d, "once.sqlite" + suffix));
    assert.throws(() => reserve(d));
  }
  const stale = dir();
  writeFileSync(join(stale, "once.sqlite-journal"), "");
  assert.throws(() => reserve(stale));
});
test("kill switch before buffered hint revokes without delivery", async (t) => {
  const r = await run(t, { stop: true });
  assert.equal(r.claims.length, 0);
  assert.equal(r.denied, 1);
});

test("manual launch requires absent NODE_OPTIONS and no Node flags", () => {
  assert.doesNotThrow(() => checkLaunch({}, []));
  for (const value of ["", "--import=example"]) {
    assert.throws(
      () => checkLaunch({ NODE_OPTIONS: value }, []),
      /Trial stopped/,
    );
  }
  assert.throws(() => checkLaunch({}, ["--inspect"]), /Trial stopped/);
});

for (const [code, frames] of Object.entries({
  EOF_NO_HEARTBEAT: ready,
  EOF_AFTER_HEARTBEAT: ready + ": keepalive\n\n",
  SERVER_PAUSED: ready + event("paused", { code: "SECRET" }),
  SERVER_HISTORY: ready + event("paused", { code: "HISTORY" }),
  INVALID_FRAME: ready + "event: SECRET\ndata: SECRET\n\n",
  STREAM_READ: new ReadableStream({
    start(c) {
      c.error(Error("SECRET"));
    },
  }),
  CANCELLED: ready + hint,
}))
  test("fixed diagnostic before cleanup " + code, async (t) => {
    const { output, claims, denied } = await run(t, {
      frames,
      stop: code === "CANCELLED",
    });
    assert.equal(claims.length, 0);
    assert.deepEqual(
      output.filter((x) => x.startsWith("Stop code")),
      ["Stop code " + code],
    );
    if (code !== "STREAM_READ") {
      assert.equal(denied, 1);
      assert.match(output.at(-1), /^Post-revoke HTTP 401/);
    }
  });
