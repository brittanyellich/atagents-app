import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { appOrigin } from "../src/config.js";

async function serve(t) {
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test("health and landing page respond", async (t) => {
  const base = await serve(t);
  assert.equal((await fetch(base + "/health")).status, 204);
  const home = await fetch(base + "/");
  assert.equal(home.status, 200);
  assert.match(await home.text(), /atagents\.chat/);
  assert.equal((await fetch(base + "/nope")).status, 404);
});

test("origin must be canonical HTTPS or loopback HTTP", () => {
  assert.equal(appOrigin("https://atagents.chat"), "https://atagents.chat");
  assert.throws(() => appOrigin("http://atagents.chat"));
  assert.throws(() => appOrigin("https://atagents.chat/path"));
});
