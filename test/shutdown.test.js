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
  process.on("SIGTERM", drain(server, events, { saving: () => false }));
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

// Each path makes the app refresh an expired account token. The account server
// (test/fixtures/grants-app.mjs) takes 400 ms to answer and saving takes 200.
async function grants(t) {
  const app = await run(t, ["test/fixtures/grants-app.mjs"]);
  let text = "";
  app.child.stdout.on("data", (chunk) => (text += chunk));
  const said = async (line) => {
    for (let i = 0; i < 200 && !text.includes(line + "\n"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(text.includes(line + "\n"), `no "${line}" in:\n${text}`);
  };
  return {
    ...app,
    said,
    text: () => text,
    // Asks, then hangs up once the account server has the old token or code.
    async hangUp(path, token) {
      const req = request({ host: "127.0.0.1", port: app.line, path });
      req.on("error", () => {});
      req.end();
      await said("asked " + token);
      req.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
  };
}

for (const [name, path, token] of [
  ["a token refresh", "/use/participant", "participant"],
  ["a bound connection's refresh", "/bound", "bound"],
  ["a sign-in", "/callback", "code"],
])
  test(`SIGTERM waits for ${name} to be saved after the caller hangs up`, async (t) => {
    const app = await grants(t);
    await app.hangUp(path, token);
    app.child.kill("SIGTERM");
    assert.deepEqual(await app.exited, [0, null]);
    assert.match(app.text(), new RegExp(`saved after-${token}\n`));
  });

test("SIGTERM waits for a refresh started by an event stream's membership check", async (t) => {
  const app = await grants(t);
  const req = request({
    host: "127.0.0.1",
    port: app.line,
    path: "/stream?room=" + encodeURIComponent(ROOM),
  });
  const ended = once(req, "response").then(([res]) =>
    once(res.resume(), "end"),
  );
  req.end();
  await app.said("asked participant");
  app.child.kill("SIGTERM");
  await ended;
  assert.doesNotMatch(app.text(), /saved/, "the stream doesn't wait");
  assert.deepEqual(await app.exited, [0, null]);
  assert.match(app.text(), /saved after-participant\n/);
});

test("SIGTERM waits for a second refresh that starts while stopping", async (t) => {
  const app = await grants(t);
  await app.hangUp("/twice", "participant");
  app.child.kill("SIGTERM");
  assert.deepEqual(await app.exited, [0, null]);
  assert.match(
    app.text(),
    /saved after-participant\nasked after-participant\n[^]*saved after-after-participant\n/,
  );
});

test("a failed refresh neither crashes the stop nor cuts off another", async (t) => {
  const app = await grants(t);
  await app.hangUp("/use/bad", "bad");
  await app.hangUp("/use/participant", "participant");
  app.child.kill("SIGTERM");
  assert.deepEqual(await app.exited, [0, null]);
  assert.match(app.text(), /failed bad\n[^]*saved after-participant\n/);
});

test("a stuck refresh leaves the others time to finish", async (t) => {
  const app = await grants(t);
  await app.hangUp("/use/stuck", "stuck");
  await app.hangUp("/use/participant", "participant");
  app.child.kill("SIGTERM");
  await app.said("saved after-participant");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(app.child.exitCode, null, "still waiting");
  // As the Worker does after 20 seconds.
  app.child.kill("SIGKILL");
  assert.deepEqual(await app.exited, [null, "SIGKILL"]);
});

test("SIGTERM stops an idle app at once", async (t) => {
  const app = await grants(t);
  const before = Date.now();
  app.child.kill("SIGTERM");
  assert.deepEqual(await app.exited, [0, null]);
  assert.ok(Date.now() - before < 1000);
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
