import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { test } from "node:test";
import {
  confirmVersion,
  deployedVersion,
} from "../scripts/confirm-version.mjs";

const ROOM = `at:space/did:plc:${"a".repeat(24)}/chat.atagents.roomSpace/x`;
const root = new URL("..", import.meta.url);

async function run(t, args, env) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const [line] = await once(child.stdout, "data");
  return { child, line: String(line).trim(), exited: once(child, "exit") };
}

// A real process with a real event stream and a request still being answered.
const APP = `
  import express from "express";
  import { createEvents, streamEvents } from "./src/events.js";
  import { drain } from "./src/shutdown.js";
  const rooms = {
    history: async () => ({ messages: [], resumeCursor: "c", complete: true }),
    register: async () => {},
    verify: async () => {},
  };
  const events = createEvents({ rooms, origin: "http://x.test", secret: "s" });
  const app = express();
  app.get("/slow", (_req, res) => setTimeout(() => res.send("finished"), 700));
  app.get("/quick", (_req, res) => res.send("ok"));
  app.get("/stream", (req, res) =>
    streamEvents(events, req, res, {
      actor: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      connection: "c",
      authorized: async () => true,
    }),
  );
  const server = app.listen(0, "127.0.0.1", () => console.log(server.address().port));
  process.on("SIGTERM", drain(server, events));
  setInterval(() => {}, 1000); // Other work must not keep it alive.
`;

test("SIGTERM ends streams at once, finishes open requests, then exits", async (t) => {
  const { child, line, exited } = await run(t, [
    "--input-type=module",
    "-e",
    APP,
  ]);
  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const get = (path) => {
    const result = { text: "" };
    result.started = new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: line, path, agent },
        (res) => {
          res.on("data", (chunk) => {
            result.text += chunk;
            resolve();
          });
          result.ended = once(res, "end").then(() => Date.now());
        },
      );
      req.on("error", reject);
      result.sent = once(req, "finish");
      req.end();
    });
    return result;
  };
  const quick = get("/quick");
  await quick.started;
  await quick.ended;
  const stream = get("/stream?room=" + encodeURIComponent(ROOM));
  await stream.started;
  const slow = get("/slow");
  await slow.sent;
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.match(stream.text, /event: ready/, stream.text);
  child.kill("SIGTERM");
  child.kill("SIGTERM");
  const streamEnded = await stream.ended;
  await slow.started;
  const slowEnded = await slow.ended;
  assert.equal(slow.text, "finished");
  assert.ok(streamEnded < slowEnded, "the stream doesn't wait");
  assert.doesNotMatch(stream.text, /paused/, "clients should reconnect");
  assert.deepEqual(await exited, [0, null]);
  assert.ok(
    Date.now() - slowEnded < 2000,
    "an idle connection doesn't hold it",
  );
});

test("the app itself stops cleanly on SIGTERM and gives its version", async (t) => {
  const port = String(20000 + (process.pid % 20000));
  const { child, exited } = await run(t, ["src/index.js"], {
    PORT: port,
    APP_ORIGIN: "http://127.0.0.1:" + port,
    CHAT_VERSION: "v-test",
  });
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("x-atagents-version"), "v-test");
  assert.equal(response.headers.get("cache-control"), "no-store");
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});

test("the deployed version comes from Wrangler's one deploy entry", () => {
  const line = (entry) => JSON.stringify(entry) + "\n";
  const session = line({ type: "wrangler-session", version: 1 });
  const deploy = line({ type: "deploy", version: 1, version_id: "abc" });
  assert.equal(deployedVersion(session + deploy), "abc");
  for (const output of [
    "",
    session,
    deploy + deploy,
    line({ type: "deploy", version_id: null }),
  ])
    assert.throws(() => deployedVersion(output), /exactly one/);
});

test("a deploy counts only once the container gives the new version", async () => {
  let time = 0;
  const clock = { now: () => time, wait: async (ms) => (time += ms) };
  const answer = (status, version) =>
    new Response(null, {
      status,
      headers: version ? { "x-atagents-version": version } : {},
    });
  const answers = [
    () => answer(204, "old"),
    () => answer(503),
    () => answer(503, "new"),
    () => {
      throw new Error("reset");
    },
    () => answer(204),
    () => answer(204, "new"),
  ];
  const asked = [];
  await confirmVersion("https://x.test", "new", {
    ...clock,
    fetch: async (url) => {
      asked.push(url);
      return answers.shift()();
    },
  });
  assert.equal(asked.length, 6);
  assert.equal(asked[0], "https://x.test/health");

  time = 0;
  await assert.rejects(
    confirmVersion("https://x.test", "new", {
      ...clock,
      fetch: async () => answer(204, "old"),
    }),
    /\(new\) is live, but its container isn't confirmed.*version old/,
  );
  assert.equal(time, 300_000);
});
