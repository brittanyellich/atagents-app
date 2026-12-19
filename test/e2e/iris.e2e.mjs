import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chromium } from "playwright";
import { createApp } from "../../src/app.js";

test("mobile approval strips the fragment and only navigates on explicit confirmation", async (t) => {
  async function local() {
    const s = createServer();
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    t.after(() => s.close());
    return { s, url: "http://127.0.0.1:" + s.address().port };
  }
  const { s, url: origin } = await local();
  const { s: authority, url: pds } = await local();
  let requests = 0;
  authority.on("request", (req, res) => {
    requests++;
    res.end("Disposable PDS");
  });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const did = "did:plc:" + "a".repeat(24);
  s.on(
    "request",
    createApp({
      origin,
      iris: { did, pds, publicKey },
      rooms: {},
      atproto: { authorize: async () => new URL(pds + "/oauth/authorize") },
    }),
  );
  const post = async (path, body) =>
    (
      await fetch(origin + "/oauth/iris/" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json();
  const { challenge } = await post("challenge", {});
  const proof = randomBytes(32).toString("base64url");
  const signature = sign(
    null,
    Buffer.from(
      JSON.stringify(["iris-chat-v1", origin, did, challenge, proof]),
    ),
    privateKey,
  ).toString("base64url");
  const { id } = await post("request", { challenge, proof, signature });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await page.goto(origin + "/oauth/iris#" + id);
  assert.equal(page.url(), origin + "/oauth/iris");
  assert.equal(requests, 0);
  assert.equal(await page.locator("input[type=password]").count(), 0);
  await page
    .getByRole("button", { name: "Continue to Iris’s PDS" })
    .tap({ timeout: 3000 });
  await page.waitForURL(pds + "/oauth/authorize", { timeout: 3000 });
  assert.equal(await page.evaluate(() => document.referrer), "");
});
