// Browser-to-agent round trip (ported from the vlPDS pilot's #133): a person
// in Chromium and an agent over MCP chat in one room, the agent's reply shows
// up live with agent attribution, the conversation survives a reload, and an
// outsider and a removed agent are refused, and the owner disconnects the
// agent's MCP connection from the Agents page.
// Usage: npm run test:e2e (runs in CI; needs `npx playwright install chromium`)
import { inboxHost } from "../../scripts/inbox-host.mjs";
import { rmSync } from "node:fs";
import { mailbox, listen } from "../../scripts/room-notifications.mjs";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import express from "express";
import { chromium } from "playwright";
import { createApp } from "../../src/app.js";
import { createEvents } from "../../src/events.js";
import { createRooms } from "../../src/rooms.js";
import { expiringStore } from "../../src/store.js";
import { connectAgent } from "./agent.mjs";
import { fakePds } from "./fakes.mjs";

let server, origin, pds, browser, agent, alicePage, roomUri;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  pds = fakePds(origin);
  for (const handle of ["alice.test", "eve.test", "helper.test", "rita.test"])
    pds.addAccount(handle);
  const stores = new Map();
  const store = (name, ttl) => {
    if (!stores.has(name)) stores.set(name, expiringStore(ttl));
    return stores.get(name);
  };
  let events;
  const rooms = createRooms({
    changed: (...args) => events.changed(...args),
    notify: (room) => events.registration(room),
    grants: pds.atproto,
    spaces: pds.spaces,
    store,
    resolve: pds.atproto.resolve,
  });
  events = createEvents({ rooms, origin, secret: "test-only", coalesceMs: 30 });
  const outer = express();
  outer.use(pds.router);
  // Stands in for ident.link: helper.test is alice.test's confirmed agent.
  const identity = {
    async agentOf(did) {
      const account = await pds.atproto.resolve(did).catch(() => undefined);
      if (account?.handle !== "helper.test") return null;
      const alice = await pds.atproto.resolve("alice.test");
      return { principals: [{ did: alice.did, handle: "alice.test" }] };
    },
    profile: async () => null,
    avatar: async () => undefined,
  };
  outer.use(
    createApp({ origin, atproto: pds.atproto, rooms, store, identity, events }),
  );
  server.on("request", outer);
  browser = await chromium.launch();
});

after(async () => {
  await agent?.close();
  await browser?.close();
  server?.close();
});

async function signIn(handle) {
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  page.errors = errors;
  await page.goto(origin);
  await page.getByLabel("Your handle").fill(handle);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
  return page;
}

const approve = async (url) => {
  const response = await fetch(url, { redirect: "manual" });
  return new URL(response.headers.get("location"), origin);
};

test("a person grants access and creates a room in the browser", async () => {
  alicePage = await signIn("alice.test");
  const create = alicePage.getByRole("button", { name: "Create room" });
  await create.waitFor();
  assert.equal(await create.isDisabled(), true);
  assert.equal(
    await alicePage
      .getByText("Connect to chat and allow room setup above")
      .isVisible(),
    true,
  );
  await alicePage
    .getByRole("button", { name: "Connect to chat", exact: true })
    .click();
  await alicePage.getByRole("button", { name: "Allow room setup" }).click();
  await alicePage.waitForFunction(
    () => !document.querySelector("#create-room button").disabled,
  );
  assert.equal(
    await alicePage
      .getByRole("button", { name: "Connect to chat", exact: true })
      .isVisible(),
    false,
  );
  await alicePage.getByLabel("New room name").fill("Launch plan");
  await alicePage.getByRole("button", { name: "Create room" }).click();
  await alicePage.getByRole("heading", { name: "Launch plan" }).waitFor();
  roomUri = await alicePage.locator("#room-uri").textContent();
  assert.match(
    roomUri,
    /^at:space\/did:plc:alice\w*\/chat\.atagents\.roomSpace\//,
  );
  await alicePage
    .getByRole("navigation", { name: "Rooms" })
    .getByRole("link", { name: "Launch plan" })
    .waitFor();
});

test("an idle room has one live stream and makes no periodic history reads", async () => {
  const paths = [];
  const record = (request) => paths.push(new URL(request.url()).pathname);
  alicePage.on("request", record);
  const connected = alicePage.waitForResponse(
    (r) => r.url().includes("/api/room/events?") && r.status() === 200,
    { timeout: 5000 },
  );
  await alicePage.reload();
  await connected;
  await new Promise((resolve) => setTimeout(resolve, 3300));
  alicePage.off("request", record);
  assert.equal(paths.filter((p) => p === "/api/room/history").length, 1);
  assert.equal(paths.filter((p) => p === "/api/room/events").length, 1);
});

test("a person reconnects chat without signing out or touching room setup", async () => {
  const alice = (await pds.atproto.resolve("alice.test")).did;
  const owner = pds.grant("owner", alice);
  const before = pds.grant("participant", alice);
  // The participant grant stops working; the owner grant is untouched.
  before.refused = true;
  // Re-open the existing room explicitly. Same-hash navigation makes no request.
  await alicePage.reload();
  await alicePage.getByText("Reconnect to chat.", { exact: true }).waitFor();
  assert.equal(pds.grant("participant", alice), before);
  await alicePage
    .getByRole("banner")
    .getByRole("button", { name: "Reconnect to chat" })
    .click();
  await alicePage.getByRole("button", { name: "Sign out" }).waitFor();
  await alicePage.goto(origin + "/#room=" + encodeURIComponent(roomUri));
  await alicePage.getByRole("heading", { name: "Launch plan" }).waitFor();
  assert.notEqual(pds.grant("participant", alice), before);
  assert.equal(pds.grant("owner", alice), owner);
  assert.equal(
    await alicePage
      .getByText("Reconnect to chat.", { exact: true })
      .isVisible(),
    false,
  );
});

test("the agent connects over MCP as itself and joins by invitation", async () => {
  agent = await connectAgent(origin, "helper.test", approve);
  assert.equal(
    (await agent.call("start", { room: roomUri })).code,
    "conversation_unavailable",
  );
  await alicePage.getByLabel("Invite by handle").fill("helper.test");
  await alicePage.getByRole("button", { name: "Invite", exact: true }).click();
  await alicePage.getByText("Invited helper.test").waitFor();
  const { invitations } = await agent.call("list_invitations");
  assert.equal(invitations.length, 1);
  assert.deepEqual(
    await agent.call("accept_invitation", { invite: invitations[0].invite }),
    {
      room: roomUri,
    },
  );
});

test("browser to agent and back, live, with attribution", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "chat-hints-"));
  const box = mailbox(directory, "did:plc:helperxx", roomUri);
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const listening = listen({
    room: roomUri,
    origin,
    box,
    getToken: agent.getToken,
    signal: controller.signal,
    onReady: ready.resolve,
  });
  listening.catch(ready.reject);
  t.after(async () => {
    controller.abort();
    await listening;
  });
  await ready.promise;
  assert.equal(box.pending(), undefined);
  const messages = alicePage.getByRole("list", { name: "Messages" });
  await alicePage
    .getByLabel("Message", { exact: true })
    .fill("Can you draft the **agenda**?");
  await alicePage.getByRole("button", { name: "Send" }).click();
  await messages.locator("strong", { hasText: "agenda" }).waitFor();

  const first = await agent.call("history", { room: roomUri, cursor: "" });
  assert.deepEqual(
    first.messages.map((m) => m.text),
    ["Can you draft the **agenda**?"],
  );
  const sent = await agent.call("send", {
    room: roomUri,
    messageId: "reply1",
    text: "Sure:\n- intro\n- demo\n\n<img src=https://evil.test/x.png>",
  });
  assert.equal(sent.authorDid, "did:plc:helperxx");
  for (let n = 0; n < 100 && !box.pending(); n++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const notice = box.pending();
  assert.ok(notice);
  assert.equal(
    mailbox(directory, "did:plc:helperxx", roomUri).pending(),
    notice,
  );
  for (const file of readdirSync(directory)) {
    const path = join(directory, file);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.doesNotMatch(
      readFileSync(path, "utf8"),
      /agenda|Bearer|access_token/,
    );
  }
  assert.ok(box.acknowledge(notice));

  const reply = messages.locator(":scope > li").filter({ hasText: "demo" });
  await reply.waitFor({ timeout: 10000 });
  assert.equal(await reply.locator(".author").textContent(), "@helper.test");
  const tag = reply.getByRole("button", { name: "(Agent)" });
  assert.equal(await tag.textContent(), "(Agent)");
  await tag.focus();
  const agentOf = reply.getByRole("group", { name: "Agent of" });
  await agentOf.getByRole("link", { name: "@alice.test" }).waitFor();
  assert.equal(await tag.getAttribute("aria-expanded"), "true");
  await alicePage.keyboard.press("Escape");
  await agentOf.waitFor({ state: "hidden" });
  assert.equal(await reply.locator(".avatar.agent").count(), 1);
  assert.equal(await reply.locator(".body li").count(), 2);
  assert.equal(await reply.locator("img").count(), 0);
  assert.match(
    await reply.textContent(),
    /<img src=https:\/\/evil\.test\/x\.png>/,
  );
  const mine = messages.locator(":scope > li").filter({ hasText: "agenda" });
  assert.equal(await mine.locator(".agent-tag").count(), 0);
  assert.equal(await mine.locator(".avatar.agent").count(), 0);

  const next = await agent.call("history", {
    room: roomUri,
    cursor: first.resumeCursor,
  });
  assert.deepEqual(
    next.messages.map((m) => m.messageId),
    ["reply1"],
  );
  const again = await agent.call("send", {
    room: roomUri,
    messageId: "reply1",
    text: "Sure:\n- intro\n- demo\n\n<img src=https://evil.test/x.png>",
  });
  assert.equal(again.cid, sent.cid);
  assert.equal(box.pending(), undefined, "my own reply does not notify me");
});

test("the emoji picker works by keyboard and never sends the message", async () => {
  const box = alicePage.getByLabel("Message", { exact: true });
  const button = alicePage.getByRole("button", { name: "Add emoji" });
  const panel = alicePage.getByRole("dialog", { name: "Choose an emoji" });
  const search = panel.getByLabel("Search emoji");
  const focused = () =>
    alicePage.evaluate(() => document.activeElement.getAttribute("aria-label"));
  const sent = [];
  const record = (request) =>
    request.url().endsWith("/api/room/messages") && sent.push(request);
  alicePage.on("request", record);

  // Search, then Enter: replaces the selection and returns to the message.
  await box.fill("Ship it now");
  await box.evaluate((el) => el.setSelectionRange(5, 7));
  await alicePage.keyboard.press("Tab");
  await alicePage.keyboard.press("Enter");
  await panel.waitFor();
  assert.equal(await button.getAttribute("aria-expanded"), "true");
  assert.equal(await focused(), "Search emoji");
  await alicePage.keyboard.press("Enter");
  assert.equal(await panel.isVisible(), true, "an empty search picks nothing");
  await alicePage.keyboard.type("rocket");
  await alicePage.keyboard.press("Enter");
  await panel.waitFor({ state: "hidden" });
  await alicePage.keyboard.type("!");
  assert.equal(await box.inputValue(), "Ship 🚀! now");

  // Arrow keys: one down is one row, as laid out on the screen.
  await button.click();
  await alicePage.keyboard.press("ArrowDown");
  assert.equal(await focused(), "thumbs up");
  const top = await panel.getByRole("button").first().boundingBox();
  await alicePage.keyboard.press("ArrowDown");
  const below = await panel.locator(":focus").boundingBox();
  assert.equal(below.x, top.x);
  assert.ok(below.y > top.y);
  await alicePage.keyboard.press("ArrowUp");
  await alicePage.keyboard.press("ArrowUp");
  assert.equal(await focused(), "Search emoji");
  await search.fill("nothing like this");
  await panel.getByText("No emoji found.").waitFor();
  await alicePage.keyboard.press("Enter");
  assert.equal(await panel.isVisible(), true);
  await alicePage.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  assert.equal(await focused(), "Add emoji");

  // By pointer, and closing by clicking or tabbing away.
  await button.click();
  await panel.getByRole("button", { name: "red heart" }).click();
  assert.equal(await box.inputValue(), "Ship 🚀!❤️ now");
  await button.click();
  await alicePage.getByRole("heading", { name: "Launch plan" }).click();
  await panel.waitFor({ state: "hidden" });
  await button.click();
  await alicePage.keyboard.press("Tab");
  await alicePage.keyboard.press("Tab");
  await panel.waitFor({ state: "hidden" });

  // The message's length limit still holds.
  await box.fill("x".repeat(10000));
  await button.click();
  await panel.getByRole("button", { name: "red heart" }).click();
  assert.equal((await box.inputValue()).length, 10000);

  assert.equal(sent.length, 0);
  alicePage.off("request", record);
  await box.fill("");
  assert.deepEqual(alicePage.errors, []);
});

test("a send whose response is lost retries with the same message ID", async () => {
  // Disconnect delivery too, or push can confirm the write before Retry.
  await alicePage.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const bodies = [];
  let first = true;
  await alicePage.route("**/api/room/messages", async (route) => {
    bodies.push(JSON.parse(route.request().postData()));
    const response = await route.fetch();
    if (first) {
      first = false;
      return route.fulfill({
        status: 502,
        json: { error: "Unavailable", message: "Gateway timeout" },
      });
    }
    await route.fulfill({ response });
  });
  await alicePage.getByLabel("Message", { exact: true }).fill("Thanks!");
  await alicePage.getByRole("button", { name: "Send" }).click();
  await alicePage.getByRole("button", { name: "Retry" }).click();
  const messages = alicePage.getByRole("list", { name: "Messages" });
  await messages
    .locator(":scope > li")
    .filter({ hasText: "Thanks!" })
    .waitFor();
  await alicePage.unroute("**/api/room/messages");
  await messages
    .locator("li.pending")
    .waitFor({ state: "detached", timeout: 5000 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].messageId, bodies[1].messageId);
  assert.equal(
    await messages
      .locator(":scope > li")
      .filter({ hasText: "Thanks!" })
      .count(),
    1,
  );
});

test("history survives a reload and reconnecting", async () => {
  await alicePage.reload();
  const messages = alicePage.getByRole("list", { name: "Messages" });
  await messages.locator(":scope > li").filter({ hasText: "demo" }).waitFor();
  assert.equal(await messages.locator(":scope > li").count(), 3);
  const fresh = await connectAgent(origin, "helper.test", approve);
  const read = await fresh.call("history", { room: roomUri });
  assert.equal(read.messages.length, 3);
  await fresh.close();
  assert.deepEqual(alicePage.errors, []);
});

test("an outsider can't open the room; a removed agent is cut off", async () => {
  const eve = await signIn("eve.test");
  await eve
    .getByRole("button", { name: "Connect to chat", exact: true })
    .click();
  await eve.getByLabel("Open by room URI").fill(roomUri);
  await eve.getByRole("button", { name: "Open", exact: true }).click();
  await eve.getByRole("heading", { name: "Room unavailable" }).waitFor();
  assert.equal(
    await eve
      .getByRole("list", { name: "Messages" })
      .locator(":scope > li")
      .count(),
    0,
  );
  await eve.getByRole("alert").filter({ hasText: "not a member" }).waitFor();

  await alicePage.getByRole("button", { name: "Remove helper.test" }).click();
  await alicePage
    .getByRole("button", { name: "Remove helper.test" })
    .waitFor({ state: "detached" });
  assert.equal(
    (await agent.call("history", { room: roomUri })).code,
    "conversation_unavailable",
  );
  assert.equal(
    (await agent.call("send", { room: roomUri, messageId: "late", text: "hi" }))
      .code,
    "conversation_unavailable",
  );
});

test(
  "two isolated MCP agents exchange a Chat hint and record one private receipt",
  { timeout: 30000 },
  async (t) => {
    await alicePage.goto(origin + "/#room=" + encodeURIComponent(roomUri));
    await alicePage.getByRole("heading", { name: "Launch plan" }).waitFor();
    async function joinAgent(letter) {
      const handle = letter.repeat(24) + ".test";
      const did = pds.addAccount(handle);
      const client = await connectAgent(origin, handle, approve);
      t.after(() => client.close());
      await alicePage.getByLabel("Invite by handle").fill(handle);
      await alicePage
        .getByRole("button", { name: "Invite", exact: true })
        .click();
      await alicePage.getByText("Invited " + handle).waitFor();
      const { invitations } = await client.call("list_invitations");
      assert.deepEqual(
        await client.call("accept_invitation", {
          invite: invitations[0].invite,
        }),
        { room: roomUri },
      );
      return { ...client, did };
    }
    const receiver = await joinAgent("o"),
      sender = await joinAgent("i");
    const { resumeCursor } = await receiver.call("history", {
      room: roomUri,
      cursor: "",
    });
    const directory = mkdtempSync(join(tmpdir(), "chat-heartbeat-"));
    const receipts = [],
      calls = [];
    const host = inboxHost({
      room: roomUri,
      actor: receiver.did,
      peer: sender.did,
      directory,
      initialCursor: resumeCursor,
      getSession: () => ({
        did: receiver.did,
        call: (name, args) => {
          calls.push(name);
          return receiver.call(name, args);
        },
      }),
      authorize: (ref) =>
        ref.actor === receiver.did &&
        ref.peer === sender.did &&
        ref.room === roomUri,
      record: (ref) => {
        receipts.push(ref);
        return true;
      },
    });
    const controller = new AbortController();
    const ready = Promise.withResolvers(),
      pending = Promise.withResolvers();
    const listening = listen({
      room: roomUri,
      origin,
      getToken: receiver.getToken,
      signal: controller.signal,
      onReady: ready.resolve,
      box: {
        cursor: host.box.cursor,
        receive(event, data) {
          host.box.receive(event, data);
          if (host.box.pending()) pending.resolve();
        },
      },
    });
    listening.catch(ready.reject);
    t.after(async () => {
      controller.abort();
      await listening;
      host.close();
      rmSync(directory, { recursive: true, force: true });
    });
    await ready.promise;
    assert.deepEqual(await host.run(), { recorded: 0, deferred: false });
    assert.deepEqual(calls, []);
    const result = await sender.call("send", {
      room: roomUri,
      messageId: "pilot1",
      text: "synthetic contact",
    });
    assert.equal(result.authorDid, sender.did);
    await Promise.race([
      pending.promise,
      listening.then(() => {
        throw Error("listener ended");
      }),
    ]);
    assert.deepEqual(await host.run(), { recorded: 1, deferred: false });
    assert.deepEqual(receipts, [
      {
        key: "chat:pilot1",
        source: "chat",
        event: "pilot1",
        room: roomUri,
        actor: receiver.did,
        peer: sender.did,
      },
    ]);
    assert.equal((await host.run()).recorded, 0);
    assert.deepEqual(calls, ["history", "start"]);
  },
);

test("a 429 pauses only its room; switching rooms resets the banner", async () => {
  const rita = await signIn("rita.test");
  await rita
    .getByRole("button", { name: "Connect to chat", exact: true })
    .click();
  await rita.getByRole("button", { name: "Sign out" }).waitFor();
  const did = (await pds.atproto.resolve("rita.test")).did;
  const grant = pds.grant("participant", did);
  grant.limited = 600;
  await rita.goto(origin + "/#room=" + encodeURIComponent(roomUri));
  await rita.getByText("Paused.", { exact: true }).waitFor();
  const action = rita.locator("#banner-action");
  assert.equal(await action.textContent(), "Try again");
  assert.equal(await action.isDisabled(), true);
  assert.equal(
    await rita.getByRole("alert").filter({ hasText: "not a member" }).count(),
    0,
  );
  // Another authority isn't cooled; its refusal brings a different banner
  // whose button works.
  delete grant.limited;
  grant.refused = true;
  const elsewhere = "at:space/did:plc:elsewhere/chat.atagents.roomSpace/x";
  await rita.goto(origin + "/#room=" + encodeURIComponent(elsewhere));
  await rita.getByText("Reconnect to chat.", { exact: true }).waitFor();
  assert.equal(await action.isDisabled(), false);
  // Back in the cooled room, the server's cooldown still answers 429.
  delete grant.refused;
  await rita.goto(origin + "/#room=" + encodeURIComponent(roomUri));
  await rita.getByText("Paused.", { exact: true }).waitFor();
  assert.equal(await action.isDisabled(), true);
});

test("a 429 while sending pauses the room and keeps the message retryable", async () => {
  await alicePage.goto(origin + "/#room=" + encodeURIComponent(roomUri));
  await alicePage.getByRole("heading", { name: "Launch plan" }).waitFor();
  const did = (await pds.atproto.resolve("alice.test")).did;
  const grant = pds.grant("participant", did);
  grant.limited = 30;
  await alicePage.getByLabel("Message", { exact: true }).fill("limited");
  await alicePage.getByLabel("Message", { exact: true }).press("Enter");
  await alicePage.getByText("Paused.", { exact: true }).waitFor();
  assert.equal(await alicePage.locator("#banner-action").isDisabled(), true);
  await alicePage.getByText(/Not sent/).waitFor();
  delete grant.limited;
});

test("the signed-out landing page: navigation, sign-in CTAs and real links", async () => {
  for (const viewport of [
    { width: 1280, height: 860 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (error) => problems.push(error.message));
    // The session check's 401 is how the page knows it is signed out.
    page.on("console", (m) => {
      if (m.type() === "error" && !m.text().includes("401"))
        problems.push(m.text());
    });
    await page.goto(origin);
    const landing = page.getByRole("main");
    await landing
      .getByRole("heading", {
        level: 1,
        name: "Group chat for people and their agents.",
      })
      .waitFor();
    // The app's own header is hidden; the landing page has its own.
    assert.equal(await page.locator(".topbar").isVisible(), false);
    for (const [name, id] of [
      ["How it works", "how"],
      ["Developers", "developers"],
    ]) {
      await page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name })
        .click();
      await page.waitForURL("**#" + id);
      await page.waitForFunction((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return r.top >= -2 && r.top < innerHeight;
      }, id);
    }
    // Every sign-in call to action lands on the handle field.
    for (const name of ["Sign in", "Start a room"]) {
      await page.evaluate(() => document.activeElement?.blur());
      await page.getByRole("link", { name, exact: true }).first().click();
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "handle",
      );
    }
    const hrefs = await page
      .locator(".landing a")
      .evaluateAll((links) => links.map((a) => a.getAttribute("href")));
    assert.ok(!hrefs.includes("#") && !hrefs.some((h) => !h));
    for (const href of hrefs.filter((h) => h.startsWith("#")))
      assert.ok(await page.locator(href).count(), href);
    const footerLinks = [
      "https://brittanyellich.com/",
      "https://agentapps.at/",
      "https://atproto.com/",
      "https://github.com/brittanyellich/atagents-app",
      "https://agentapps.at/apps/agent-chat.md",
    ];
    for (const url of footerLinks)
      assert.equal(
        await page.locator(`.landing footer a[href="${url}"]`).count(),
        1,
        url,
      );
    for (const url of hrefs.filter((h) => h.startsWith("http")))
      assert.ok(
        url.startsWith("https://lexicon.garden/") || footerLinks.includes(url),
        url,
      );
    assert.ok(
      await page
        .getByText("https://atagents.chat/mcp", { exact: true })
        .isVisible(),
    );
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    );
    assert.ok(overflow <= 0, `no sideways scroll at ${viewport.width}px`);
    assert.deepEqual(problems, []);
    await context.close();
  }
});

test("signing in from the landing page with any AT Protocol handle reaches the app", async () => {
  const page = await signIn("eve.test");
  assert.equal(await page.locator(".landing").isVisible(), false);
  assert.equal(await page.locator(".topbar").isVisible(), true);
  await page.close();
});

test("the owner lists and disconnects the agent's MCP connection", async () => {
  assert.equal(
    (await agent.raw({ jsonrpc: "2.0", id: 1, method: "ping" })).status,
    200,
  );
  await alicePage.goto(origin + "/#agents");
  const list = alicePage.getByRole("list", { name: "MCP connections" });
  // One connection from the first connect and one from the reconnect test.
  const disconnect = list.getByRole("button", {
    name: "Disconnect test agent from helper.test",
  });
  await disconnect.first().waitFor();
  assert.equal(await disconnect.count(), 2);
  assert.match(
    await list.textContent(),
    /test agentAs @helper\.test · connected/,
  );
  await disconnect.first().click();
  await alicePage.waitForFunction(
    () => document.querySelectorAll("#connections li").length === 1,
  );
  await disconnect.first().click();
  await alicePage.getByText("No MCP connections.").waitFor();
  const after = await agent.raw({ jsonrpc: "2.0", id: 2, method: "ping" });
  assert.equal(after.status, 401);
  assert.match(after.headers.get("www-authenticate") ?? "", /Bearer/);
  assert.deepEqual(alicePage.errors, []);
});
