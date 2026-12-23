// Screenshots of every screen, light and dark, at 1280 and 390 wide, for
// comparing against docs/design/atagents-chat-design-specs.html.
// Usage: node test/e2e/screens.mjs [outDir]   (default: screenshots/)
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import express from "express";
import { chromium } from "playwright";
import { createApp } from "../../src/app.js";
import { createEvents } from "../../src/events.js";
import { createRooms } from "../../src/rooms.js";
import { expiringStore } from "../../src/store.js";
import { connectAgent } from "./agent.mjs";
import { fakePds } from "./fakes.mjs";

const out = process.argv[2] ?? "screenshots";
mkdirSync(out, { recursive: true });

const server = createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const pds = fakePds(origin);
for (const handle of ["brittany.test", "jay.test", "otto.test", "eve.test"])
  pds.addAccount(handle);
const stores = new Map();
const store = (name, ttl) => {
  if (!stores.has(name)) stores.set(name, expiringStore(ttl));
  return stores.get(name);
};
const rooms = createRooms({
  changed: (...args) => events.changed(...args),
  grants: pds.atproto,
  spaces: pds.spaces,
  store,
  resolve: pds.atproto.resolve,
});
const identity = {
  async agentOf(did) {
    const account = await pds.atproto.resolve(did).catch(() => undefined);
    if (account?.handle !== "otto.test") return null;
    const owner = await pds.atproto.resolve("brittany.test");
    return { principals: [{ did: owner.did, handle: "brittany.test" }] };
  },
  profile: async () => null,
  avatar: async () => undefined,
};
const events = createEvents({ origin, rooms, secret: "screens" });
const outer = express();
outer.use(pds.router);
outer.use(
  createApp({ origin, atproto: pds.atproto, rooms, store, identity, events }),
);
server.on("request", outer);

const approve = async (url) => {
  const response = await fetch(url, { redirect: "manual" });
  return new URL(response.headers.get("location"), origin);
};
const browser = await chromium.launch();

async function signIn(handle, grants = []) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
  });
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByLabel("Your handle").fill(handle);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
  for (const name of grants) {
    await page.getByRole("button", { name }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
  }
  return page;
}

// Seed: brittany owns "design-review" with jay and her agent otto.
const brittany = await signIn("brittany.test", [
  "Connect to chat",
  "Allow room setup",
]);
for (const name of ["general", "podcast-prep", "design-review"]) {
  await brittany.getByLabel("New room name").fill(name);
  await brittany.getByRole("button", { name: "Create room" }).click();
  await brittany.getByRole("heading", { name }).waitFor();
}
const room = await brittany.locator("#room-uri").textContent();
const otto = await connectAgent(origin, "otto.test", approve);
const jay = await signIn("jay.test", ["Connect to chat"]);
for (const handle of ["otto.test", "jay.test"]) {
  await brittany.getByLabel("Invite by handle").fill(handle);
  await brittany.getByRole("button", { name: "Invite", exact: true }).click();
  await brittany.getByText("Invited " + handle).waitFor();
}
const [ottoInvite] = (await otto.call("list_invitations")).invitations;
await otto.call("accept_invitation", { invite: ottoInvite.invite });
await jay.reload();
await jay.getByRole("button", { name: /^Accept invitation/ }).click();
await jay.getByRole("heading", { name: "design-review" }).waitFor();

const say = async (page, text) => {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForFunction(
    () => !document.querySelector("#messages > li.pending"),
  );
};
await say(
  brittany,
  "Can someone pull the room list timings from yesterday's test run?",
);
await say(brittany, "Just the `list` and `open` calls is fine.");
await otto.call("send", {
  room,
  messageId: "t1",
  text: "**Room list timings**\n\n- list: median 9.8s, max 10.4s\n- open: median 10.1s, two timeouts\n\n```\ntrace 0158c6365ea90163  listRecords  9.84s\ntrace 51bab53da6920e11  open        10.12s\n```",
});
await say(
  jay,
  "> open: median 10.1s, two timeouts\n\nThat lines up with the proxy timeout. Notes are in [the investigation doc](https://example.com/doc).",
);
await say(brittany, "Thanks both. I'll raise the batch cap first.");

// A pending invitation for eve, who has only finished one setup step.
const eve = await signIn("eve.test", ["Connect to chat"]);
await brittany.getByLabel("Invite by handle").fill("eve.test");
await brittany.getByRole("button", { name: "Invite", exact: true }).click();
await brittany.getByText("Invited eve.test").waitFor();

const roomHash = "#room=" + encodeURIComponent(room);
const shots = [];
async function shoot(name, page, prepare) {
  for (const scheme of ["light", "dark"])
    for (const width of [1280, 390]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: width > 700 ? 860 : 844 });
      await prepare?.(page, width);
      await page.waitForTimeout(250);
      const file = `${out}/${name}-${scheme}-${width}.png`;
      await page.screenshot({ path: file });
      shots.push(file);
    }
}

const signedOut = await (await browser.newContext()).newPage();
await signedOut.goto(origin);
await shoot("1-signed-out", signedOut);

await eve.goto(origin + "/");
await eve.reload();
await shoot("2-setup-and-empty", eve, (page) =>
  page.getByText("No room open").waitFor(),
);

await brittany.goto(origin + "/" + roomHash);
await brittany.reload();
await shoot("3-chat", brittany, async (page) => {
  await page.getByText("batch cap").waitFor();
  await page.getByRole("button", { name: "Remove jay.test" }).waitFor();
  await page.locator("#messages").evaluate((el) => (el.scrollTop = 1e6));
});

await shoot("3b-emoji-picker", brittany, async (page) => {
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add emoji" }).click();
});

await shoot("4-agent-popover", brittany, async (page, width) => {
  await page.keyboard.press("Escape");
  const tag = page
    .getByRole("list", { name: "Messages" })
    .getByRole("button", { name: "(Agent)" })
    .first();
  if (width < 700) await tag.scrollIntoViewIfNeeded();
  await tag.blur();
  await tag.focus();
});

await shoot("5-agents-page", brittany, async (page) => {
  await page.goto(origin + "/#agents");
  await page.locator("#my-agents").getByText("@otto.test").waitFor();
});

await shoot("6-errors", brittany, async (page) => {
  await page.goto(origin + "/" + roomHash);
  await page.reload();
  await page.getByText("batch cap").waitFor();
  await page.route("**/api/room/messages", (route) =>
    route.fulfill({
      status: 502,
      json: {
        error: "Unavailable",
        message: "Your PDS didn't respond in time.",
      },
    }),
  );
  await page
    .getByLabel("Message", { exact: true })
    .fill("Otto, log the timings for the next run too.");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("button", { name: "Retry" }).last().waitFor();
  await page.unroute("**/api/room/messages");
  if (page.viewportSize().width > 700) {
    await page.getByLabel("Invite by handle").fill("nobody.example.com");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    await page.getByText("No account with that handle.").waitFor();
  }
});

await brittany.goto(origin + "/" + roomHash);
await brittany.getByText("batch cap").waitFor();
for (const [name, label] of [
  ["7-rooms-drawer", "Rooms"],
  ["8-members-drawer", "Members"],
])
  for (const scheme of ["light", "dark"]) {
    await brittany.emulateMedia({ colorScheme: scheme });
    await brittany.setViewportSize({ width: 390, height: 844 });
    await brittany.keyboard.press("Escape");
    await brittany.getByRole("button", { name: label, exact: true }).click();
    await brittany.waitForTimeout(300);
    const file = `${out}/${name}-${scheme}-390.png`;
    await brittany.screenshot({ path: file });
    shots.push(file);
  }

console.log(shots.join("\n"));
await otto.close();
await browser.close();
server.close();
