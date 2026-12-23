// Reactions in two real browser windows on one fake PDS: asking for the
// permission, adding, removing, live updates, and starting again after a
// cursor that is too old.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import express from "express";
import { chromium } from "playwright";
import { createApp } from "../../src/app.js";
import { createEvents } from "../../src/events.js";
import { reactionRecord } from "../../src/reaction-record.js";
import { createReactions } from "../../src/reactions.js";
import { createRooms } from "../../src/rooms.js";
import { REACTION } from "../../src/scopes.js";
import { expiringStore } from "../../src/store.js";
import { fakePds } from "./fakes.mjs";

let server, origin, pds, browser, rooms, room, alice, bob, alicePage, bobPage;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  pds = fakePds(origin);
  alice = pds.addAccount("alice.test");
  bob = pds.addAccount("bob.test");
  const store = (_name, ttl) => expiringStore(ttl);
  let events;
  const changed = (...args) => events.changed(...args);
  const { atproto, spaces } = pds;
  rooms = createRooms({
    changed,
    grants: atproto,
    spaces,
    store,
    resolve: atproto.resolve,
  });
  events = createEvents({ rooms, origin, secret: "test-only", coalesceMs: 30 });
  const outer = express();
  outer.use(pds.router);
  outer.use(
    createApp({
      origin,
      atproto,
      rooms,
      store,
      events,
      reactions: createReactions({ grants: atproto, rooms, spaces, changed }),
      canReact: true,
    }),
  );
  server.on("request", outer);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function signIn(handle, options) {
  const page = await (await browser.newContext(options)).newPage();
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error));
  await page.goto(origin);
  await page.getByLabel("Your handle").fill(handle);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.locator("#signed-in").waitFor();
  const connect = page.locator("#connect-chat button");
  if (await connect.isVisible()) await connect.click();
  await page.locator("#step-chat.done").waitFor({ state: "attached" });
  return page;
}
const open = async (page) => {
  await page.goto(origin + "/#room=" + encodeURIComponent(room));
  await page.reload();
  await item(page, "Second").waitFor();
};
const item = (page, text) =>
  page
    .getByRole("list", { name: "Messages" })
    .locator(":scope > li")
    .filter({ hasText: text });
const chip = (page, text, name) =>
  item(page, text).getByRole("button", { name, exact: true });
const focused = (page) =>
  page.evaluate(() => document.activeElement.getAttribute("aria-label"));

test("the first reaction asks for permission, then returns to the room", async () => {
  alicePage = await signIn("alice.test");
  await alicePage.getByRole("button", { name: "Allow room setup" }).click();
  await alicePage.waitForFunction(
    () => !document.querySelector("#create-room button").disabled,
  );
  ({ room } = await rooms.create(alice, { name: "Launch" }));
  await pds.spaces.putMembers({ did: alice }, room, [{ did: bob }]);
  await rooms.send(alice, room, { messageId: "m1", text: "Ship today?" });
  await rooms.send(alice, room, { messageId: "m2", text: "Second thought" });
  await open(alicePage);

  await item(alicePage, "Ship today").hover();
  await item(alicePage, "Ship today")
    .getByRole("button", { name: "Add a reaction to the message from" })
    .click();
  const allow = alicePage.getByRole("button", { name: "Allow reactions" });
  await allow.waitFor();
  assert.equal(pds.grant("reactions", alice), undefined);
  assert.ok(await allow.evaluate((el) => el === document.activeElement));
  await alicePage.keyboard.press("Enter");
  await alicePage.getByRole("heading", { name: "Launch" }).waitFor();
  await item(alicePage, "Ship today").waitFor();
  assert.ok(pds.grant("reactions", alice));
  assert.equal(await allow.isVisible(), false);
});

test("a reaction by keyboard shows live to others, who can join in and leave", async () => {
  bobPage = await signIn("bob.test");
  await open(bobPage);
  await item(bobPage, "Ship today").waitFor();

  await item(alicePage, "Ship today").locator(".react-add").focus();
  await alicePage.keyboard.press("Enter");
  await alicePage.keyboard.type("rocket");
  await alicePage.keyboard.press("Enter");
  const mine = chip(alicePage, "Ship today", "rocket, 1");
  await mine.waitFor();
  assert.equal(await mine.getAttribute("aria-pressed"), "true");
  assert.match(await focused(alicePage), /^Add a reaction/);
  assert.equal(
    await alicePage.getByLabel("Message", { exact: true }).inputValue(),
    "",
    "the emoji isn't typed into the message",
  );

  const theirs = chip(bobPage, "Ship today", "rocket, 1");
  await theirs.waitFor();
  assert.equal(await theirs.getAttribute("aria-pressed"), "false");
  assert.equal(await item(bobPage, "Second").locator(".reaction").count(), 0);
  await theirs.click();
  await bobPage.getByRole("button", { name: "Allow reactions" }).click();
  await chip(bobPage, "Ship today", "rocket, 1").focus();
  await bobPage.keyboard.press("Space");
  const both = chip(bobPage, "Ship today", "rocket, 2");
  await both.waitFor();
  assert.equal(await both.getAttribute("aria-pressed"), "true");
  assert.equal(await focused(bobPage), "rocket, 2", "focus stays put");
  await chip(alicePage, "Ship today", "rocket, 2").waitFor();

  const who = item(alicePage, "Ship today").getByRole("button", {
    name: "Who reacted",
  });
  await who.click();
  assert.equal(await who.getAttribute("aria-expanded"), "true");
  assert.equal(
    await item(alicePage, "Ship today").locator(".reaction-list").textContent(),
    "🚀 @alice.test, @bob.test",
  );
  await both.press("Enter");
  await chip(bobPage, "Ship today", "rocket, 1").waitFor();
  await chip(alicePage, "Ship today", "rocket, 1").waitFor();
  assert.equal(
    await item(alicePage, "Ship today").locator(".reaction-list").textContent(),
    "🚀 @alice.test",
  );
  await alicePage.reload();
  await chip(alicePage, "Ship today", "rocket, 1").waitFor();
  // Taking back the last one leaves nothing, and the keyboard isn't lost.
  await chip(alicePage, "Ship today", "rocket, 1").press("Enter");
  await item(alicePage, "Ship today")
    .locator(".reaction")
    .waitFor({ state: "detached" });
  assert.match(await focused(alicePage), /^Add a reaction/);
});

test("one update with a message and a reaction to it shows both", async () => {
  // Both land within one coalesced read.
  const update = alicePage.waitForFunction(() =>
    [...document.querySelectorAll("#messages > li")].some(
      (li) =>
        li.textContent.includes("Hot take") &&
        li.querySelector(".reaction")?.dataset.reaction === "🔥",
    ),
  );
  const { cid } = await rooms.send(bob, room, {
    messageId: "hot",
    text: "Hot take",
  });
  const { rkey, record } = reactionRecord(room, {
    author: bob,
    messageId: "hot",
    cid,
    emoji: "🔥",
  });
  await pds.spaces.createRecord({ did: bob }, room, REACTION, rkey, record);
  await update;
  assert.equal(
    await item(alicePage, "Hot take").locator(".reaction").count(),
    1,
  );
});

test("messages show even if reactions can't load, and a failed one says so", async () => {
  await alicePage.route("**/api/room/reactions**", (route) =>
    route.fulfill({
      status: 502,
      json: { error: "Unavailable", message: "No answer." },
    }),
  );
  await alicePage.reload();
  await item(alicePage, "Second").waitFor();
  await alicePage.getByText("Reactions couldn't be loaded.").waitFor();
  await item(alicePage, "Second").locator(".react-add").press("Enter");
  await alicePage.keyboard.type("eyes");
  await alicePage.keyboard.press("Enter");
  await alicePage.getByText("Reaction not saved: No answer.").waitFor();
  assert.equal(await item(alicePage, "Second").locator(".reaction").count(), 0);
  await alicePage.unroute("**/api/room/reactions**");
  // Reacting too much holds back reactions only, not the room.
  await alicePage.route("**/api/room/reactions", (route) =>
    route.fulfill({
      status: 429,
      json: { error: "TooManyReactions", message: "Wait.", retryAfter: 60 },
    }),
  );
  await item(alicePage, "Second").locator(".react-add").press("Enter");
  await alicePage.keyboard.type("eyes");
  await alicePage.keyboard.press("Enter");
  await alicePage.getByText("Reaction not saved: Wait.").waitFor();
  assert.equal(await alicePage.locator("#banner").isVisible(), false);
  await rooms.send(bob, room, { messageId: "live1", text: "Still live" });
  await item(alicePage, "Still live").waitFor();
  await alicePage.unroute("**/api/room/reactions");
  await alicePage.reload();
  await item(alicePage, "Second").waitFor();
});

test("the composer's own picker still writes in the message", async () => {
  await item(alicePage, "Second").locator(".react-add").press("Enter");
  const panel = alicePage.getByRole("dialog", { name: "Choose an emoji" });
  await panel.waitFor();
  await alicePage.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  assert.match(await focused(alicePage), /^Add a reaction/);
  await alicePage.getByRole("button", { name: "Add emoji" }).click();
  await panel.getByRole("button", { name: "red heart" }).click();
  const box = alicePage.getByLabel("Message", { exact: true });
  assert.equal(await box.inputValue(), "❤️");
  assert.equal(await item(alicePage, "Second").locator(".reaction").count(), 0);
  await box.fill("");
});

test("on a phone the controls are big enough and nothing scrolls sideways", async () => {
  const phone = await signIn("bob.test", {
    viewport: { width: 390, height: 780 },
    hasTouch: true,
    isMobile: true,
  });
  await open(phone);
  await item(phone, "Second").locator(".react-add").tap();
  const panel = phone.getByRole("dialog", { name: "Choose an emoji" });
  await panel.getByRole("button", { name: "party popper" }).tap();
  const added = chip(phone, "Second", "party popper, 1");
  await added.waitFor();
  for (const control of [added, item(phone, "Second").locator(".react-add")]) {
    const { width, height } = await control.boundingBox();
    assert.ok(width >= 44 && height >= 44, `${width} × ${height}`);
  }
  assert.ok(
    await phone.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        document.getElementById("messages").scrollWidth <=
          document.getElementById("messages").clientWidth,
    ),
  );
  if (process.env.SCREENSHOTS) {
    await alicePage.screenshot({ path: process.env.SCREENSHOTS + "/wide.png" });
    await phone.screenshot({ path: process.env.SCREENSHOTS + "/phone.png" });
  }
  assert.deepEqual(phone.errors, []);
  await phone.context().close();
});

test("your own reaction coming back live doesn't rebuild its button", async () => {
  await open(bobPage);
  await item(bobPage, "Ship today").locator(".react-add").click();
  await bobPage
    .getByRole("dialog", { name: "Choose an emoji" })
    .getByRole("button", { name: "rocket" })
    .click();
  const added = item(bobPage, "Ship today").locator('[data-reaction="🚀"]');
  await added.waitFor();
  const button = await added.elementHandle();
  // Later than the reaction, so once this shows, that has been handled too.
  await rooms.send(alice, room, { messageId: "later", text: "Later on" });
  await item(bobPage, "Later on").waitFor();
  assert.ok(await button.evaluate((el) => el.isConnected));
});

test("a name that loads late still replaces the account's address", async () => {
  await open(alicePage);
  const carol = pds.addAccount("carol.test");
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await alicePage.route("**/api/accounts?**", async (route) => {
    if (route.request().url().includes(encodeURIComponent(carol))) await held;
    await route.continue();
  });
  await pds.spaces.putMembers({ did: alice }, room, [{ did: carol }]);
  const { cid } = await rooms
    .history(alice, room)
    .then(({ messages }) =>
      messages.find(({ messageId }) => messageId === "m2"),
    );
  const { rkey, record } = reactionRecord(room, {
    author: alice,
    messageId: "m2",
    cid,
    emoji: "👀",
  });
  await pds.spaces.createRecord({ did: carol }, room, REACTION, rkey, record);
  // The fake server only tells the room about writes made through Chat.
  await rooms.send(bob, room, { messageId: "nudge", text: "Look up" });
  const eyes = item(alicePage, "Second").locator('[data-reaction="👀"]');
  await eyes.waitFor();
  assert.equal(await eyes.getAttribute("title"), carol);
  await item(alicePage, "Second")
    .getByRole("button", { name: "Who reacted" })
    .click();
  const list = item(alicePage, "Second").locator(".reaction-list");
  await list.getByText(carol).waitFor();
  release();
  await list.getByText("@carol.test").waitFor();
  assert.equal(await eyes.getAttribute("title"), "@carol.test");
  await alicePage.unroute("**/api/accounts?**");
});

test("a cursor too old reloads the room once, keeps unsent text, and never loops", async () => {
  const histories = [];
  bobPage.on("request", (request) => {
    if (request.url().includes("/api/room/history?")) histories.push(request);
  });
  await open(bobPage);
  await item(bobPage, "Second").waitFor();
  await bobPage.route("**/api/room/messages", (route) =>
    route.fulfill({ status: 502, json: { error: "Unavailable" } }),
  );
  await bobPage.getByLabel("Message", { exact: true }).fill("Not sent yet");
  await bobPage.getByRole("button", { name: "Send" }).click();
  await bobPage.getByRole("button", { name: "Retry" }).waitFor();
  await bobPage.unroute("**/api/room/messages");
  await bobPage.getByLabel("Message", { exact: true }).fill("A draft");

  histories.length = 0;
  pds.space(room).flooded = true;
  await rooms.send(alice, room, { messageId: "m3", text: "After the flood" });
  await bobPage.getByText("Too much had changed").waitFor();
  await item(bobPage, "After the flood").waitFor();
  assert.equal(await item(bobPage, "Second").count(), 1);
  assert.equal(await item(bobPage, "Not sent yet").count(), 1);
  assert.equal(
    await bobPage.getByLabel("Message", { exact: true }).inputValue(),
    "A draft",
  );
  assert.equal(histories.length, 1);

  // It happens again right away: say so and stop.
  await rooms.send(alice, room, { messageId: "m4", text: "And again" });
  await bobPage.getByText("Live updates paused.").waitFor();
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal(histories.length, 1);

  // Opening it by hand works, and what wasn't sent can be.
  pds.space(room).flooded = false;
  await bobPage.getByRole("button", { name: "Retry" }).click();
  await item(bobPage, "Not sent yet").locator(".sent").waitFor();
  assert.deepEqual([...alicePage.errors, ...bobPage.errors], []);
});
