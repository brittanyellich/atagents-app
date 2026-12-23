import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { irisInbox } from "../scripts/iris-inbox.mjs";

const actor = "did:plc:" + "a".repeat(24),
  peer = "did:plc:" + "b".repeat(24);
const room = "at:space/" + actor + "/chat.atagents.roomSpace/pilot";
const link = "https://atagents.chat/oauth/iris#" + "a".repeat(43);
function setup(t) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const directory = mkdtempSync(join(tmpdir(), "iris-inbox-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const calls = [],
    records = [],
    ended = Promise.withResolvers(),
    abort = new AbortController();
  let writer;
  const phone = {
    link,
    async collect() {
      calls.push("collect");
    },
    async fetch(url, init) {
      assert.equal(url.origin, "https://atagents.chat");
      assert.equal(new Headers(init.headers).has("authorization"), false);
      if (url.pathname === "/mcp/events") {
        assert.equal(url.searchParams.get("room"), room);
        assert.equal(url.searchParams.get("hints"), "1");
        return new Response(
          new ReadableStream({
            start(controller) {
              writer = (event, body) =>
                controller.enqueue(
                  new TextEncoder().encode(
                    "event: " +
                      event +
                      "\ndata: " +
                      JSON.stringify(body) +
                      "\n\n",
                  ),
                );
              init.signal.addEventListener(
                "abort",
                () => {
                  try {
                    controller.close();
                  } catch {}
                },
                { once: true },
              );
              writer("pending", { room, resumeCursor: "now" });
              writer("ready", { room, resumeCursor: "now" });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      assert.equal(url.pathname, "/mcp");
      if (init.method === "GET") return new Response(null, { status: 405 });
      const { method, id, params } = JSON.parse(init.body);
      if (method === "notifications/initialized")
        return new Response(null, { status: 202 });
      let result;
      if (method === "initialize")
        result = {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      else {
        assert.equal(method, "tools/call");
        assert.equal(params.arguments.room, room);
        calls.push(params.name);
        const data =
          params.name === "start"
            ? { room }
            : {
                room,
                historyStatus: "messages",
                resumeCursor: "now",
                messages: [
                  { authorDid: peer, messageId: "msg1", text: "sensitive" },
                ],
              };
        result = phone.tooOld
          ? {
              content: [],
              isError: true,
              structuredContent: { code: phone.tooOld },
            }
          : { content: [], structuredContent: data };
      }
      return Response.json({ id, jsonrpc: "2.0", result });
    },
  };
  const options = {
    actor,
    peer,
    room,
    directory,
    initialCursor: "initial",
    privateKey,
    hostKey: publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
    signal: abort.signal,
    irisPhone: async ({ did }) => {
      assert.equal(did, actor);
      calls.push("begin");
      return phone;
    },
    confirmInPrivatePaseo: async (value) => {
      assert.equal(value, link);
      calls.push("confirm");
      return true;
    },
    authorize: (ref) =>
      ref.actor === actor && ref.peer === peer && ref.room === room,
    record: (ref) => {
      records.push(ref);
      return true;
    },
    onEnded: ended.resolve,
  };
  return {
    options,
    phone,
    calls,
    records,
    abort,
    lost: ended.promise,
    revoke: () => writer("paused", { code: "ReconnectRequired" }),
  };
}
test(
  "one private confirmation binds the listener and inbox and revocation stops delivery",
  { timeout: 5000 },
  async (t) => {
    const f = setup(t);
    const host = await irisInbox(f.options);
    t.after(() => host.close());
    assert.deepEqual(Object.keys(host).sort(), ["close", "run"]);
    assert.equal((await host.run()).recorded, 1);
    assert.equal((await host.run()).recorded, 0);
    assert.deepEqual(f.calls, [
      "begin",
      "confirm",
      "collect",
      "history",
      "start",
    ]);
    assert.equal(f.records.length, 1);
    assert.ok(!JSON.stringify(f.records).includes("sensitive"));
    f.revoke();
    await f.lost;
    assert.throws(() => host.run(), /unavailable/);
    await host.close();
  },
);
test("no request without policy and key match, no collect after denial or substitution", async (t) => {
  const f = setup(t);
  await assert.rejects(irisInbox({ ...f.options, hostKey: "wrong" }));
  await assert.rejects(irisInbox({ ...f.options, authorize: () => false }));
  assert.deepEqual(f.calls, []);
  await assert.rejects(
    irisInbox({ ...f.options, confirmInPrivatePaseo: () => false }),
  );
  f.phone.link = "https://foreign.example/";
  await assert.rejects(irisInbox(f.options));
  assert.deepEqual(f.calls, ["begin", "begin"]);
});
test("cancel during confirmation prevents collection", async (t) => {
  const f = setup(t);
  await assert.rejects(
    irisInbox({
      ...f.options,
      confirmInPrivatePaseo: () => {
        f.abort.abort();
        return true;
      },
    }),
  );
  assert.deepEqual(f.calls, ["begin"]);
});

test("Iris reports a cursor too old to catch up, and no other refusal", async (t) => {
  for (const [code, restart] of [
    ["history_restart_required", true],
    ["rate_limited", undefined],
  ]) {
    const f = setup(t);
    f.phone.tooOld = code;
    const host = await irisInbox(f.options);
    t.after(() => host.close());
    const result = await host.run();
    assert.equal(result.restart, restart, code);
    assert.equal(result.deferred, true);
    assert.equal(f.records.length, 0);
  }
});
