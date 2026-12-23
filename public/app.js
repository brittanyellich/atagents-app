import { EMOJI, emojiPicker } from "/emoji.js";
import { escapeHtml, renderMarkdown } from "/markdown.js";
import { PER_MESSAGE, reactionModel } from "/reactions.js";

const $ = (id) => document.getElementById(id);
const GROUP_MS = 5 * 60_000;

class ApiError extends Error {
  constructor(status, body) {
    super(body?.message ?? "Something went wrong on the server. Try again.");
    this.status = status;
    this.code = body?.error;
    this.retryAfter = Number.isInteger(body?.retryAfter)
      ? body.retryAfter
      : undefined;
  }
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(
      path,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
  } catch {
    throw new ApiError(undefined, {
      message: "Couldn't reach atagents.chat. Check your connection.",
    });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && me) showBanner("session");
    throw new ApiError(response.status, data);
  }
  return data;
}

function showError(error) {
  $("error").textContent = error ? error.message : "";
}

// --- Banners (top of the app, above the three columns) ---------------------

const BANNERS = {
  session: {
    title: "Session expired.",
    text: "Sign in again to keep chatting.",
    action: "Sign in again",
    icon: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    run: () => (location.href = "/"),
  },
  reconnect: {
    danger: true,
    title: "Reconnect to chat.",
    text: "Your account's server stopped accepting atagents.chat's access. Reconnect to keep chatting.",
    action: "Reconnect to chat",
    icon: "M4 4v5h5M20 20v-5h-5M5.1 15a7 7 0 0 0 12.6 2M18.9 9A7 7 0 0 0 6.3 7",
    run: () => $("reconnect-chat").requestSubmit(),
  },
  rate: {
    title: "Paused.",
    text: "Your account's server is limiting room access.",
    action: "Try again",
    icon: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    run: () => retryAfterPause(),
  },
  pds: {
    danger: true,
    title: "Live updates interrupted.",
    text: "Trying to reconnect. Check any unsent messages before retrying.",
    action: "Try now",
    icon: "M12 9v4m0 4h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
    run: () => startStream(),
  },
};
let banner;
function showBanner(kind) {
  if (banner === "session") return;
  if (kind !== "rate") endPause();
  banner = kind;
  const spec = BANNERS[kind];
  const el = $("banner");
  el.hidden = !spec;
  if (!spec) return;
  el.classList.toggle("danger", Boolean(spec.danger));
  $("banner-icon").setAttribute("d", spec.icon);
  $("banner-title").textContent = spec.title;
  $("banner-text").textContent = spec.text;
  $("banner-action").textContent = spec.action;
  $("banner-action").disabled = false;
  $("banner-action").onclick = spec.run;
}
// A 429 pauses the room it happened in: its history loop stops, and the
// person can try once the server's wait is over. Nothing retries on its own.
// Other rooms go through the server's own cooldown.
let paused; // { uri, until, timer }
function pause(error) {
  stopStream();
  endPause();
  showBanner("rate");
  const until = Date.now() + (error.retryAfter ?? 60) * 1000;
  const state = { uri: current?.uri, until };
  state.timer = setTimeout(() => {
    if (paused === state) $("banner-action").disabled = false;
  }, until - Date.now());
  paused = state;
  const at = new Date(until).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  $("banner-text").textContent =
    "Your account's server is limiting room access. Try again after " +
    at +
    ".";
  $("banner-action").disabled = true;
}
function endPause() {
  if (!paused) return;
  clearTimeout(paused.timer);
  paused = undefined;
  $("banner-action").disabled = false;
  if (banner === "rate") {
    banner = undefined;
    $("banner").hidden = true;
  }
}
function retryAfterPause() {
  if (!paused || Date.now() < paused.until) return;
  const { uri } = paused;
  endPause();
  if (uri && uri === current?.uri) openRoom(uri);
}

function clearBanner(kind) {
  if (kind === "rate") return endPause();
  if (banner === kind) {
    banner = undefined;
    $("banner").hidden = true;
  }
}

// --- Accounts, avatars and the Agent tag -------------------------------------

let me;
const accounts = new Map();

async function learn(dids) {
  const missing = [...new Set(dids)].filter((did) => !accounts.has(did));
  if (!missing.length) return;
  const { accounts: found } = await api(
    "/api/accounts?dids=" + encodeURIComponent(missing.join(",")),
  );
  for (const account of found) accounts.set(account.did, account);
}

const nameOf = (did) => {
  const handle = accounts.get(did)?.handle;
  return handle ? "@" + handle : did;
};
const handleOf = (did) => accounts.get(did)?.handle ?? did;

const ROBOT =
  '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 4v3M6 8h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm3 5h.01M15 13h.01M10 16.5h4"/></svg>';

// Circles for people, squircles for confirmed agents. Real avatars come
// through /api/avatar so the page never loads a remote image.
function avatar(did, { small = false } = {}) {
  const account = accounts.get(did);
  const span = document.createElement("span");
  span.className =
    "avatar" + (account?.agent ? " agent" : "") + (small ? " small" : "");
  span.setAttribute("aria-hidden", "true");
  const fallback = () => {
    if (account?.agent) span.innerHTML = ROBOT;
    else span.textContent = (account?.handle ?? "?").charAt(0).toUpperCase();
  };
  if (account?.avatar) {
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.src = "/api/avatar?did=" + encodeURIComponent(did);
    img.onerror = () => {
      img.remove();
      fallback();
    };
    span.append(img);
  } else fallback();
  return span;
}

let popoverIds = 0;
// The "Agent" tag reads as "(Agent)" and opens an "Agent of" popover listing
// each principal whose ident.link endorsement checked out.
function agentTag(did) {
  const account = accounts.get(did);
  if (!account?.agent) return document.createTextNode("");
  const id = "agent-of-" + ++popoverIds;
  const wrap = document.createElement("span");
  wrap.className = "agent-wrap";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "agent-tag";
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", id);
  button.setAttribute("aria-describedby", id);
  button.innerHTML =
    '<span class="visually-hidden">(</span>Agent<span class="visually-hidden">)</span>';
  const pop = document.createElement("div");
  pop.className = "agent-of";
  pop.id = id;
  pop.setAttribute("role", "group");
  pop.setAttribute("aria-label", "Agent of");
  pop.hidden = true;
  const list = document.createElement("ul");
  for (const principal of account.agent.principals) {
    accounts.set(principal.did, {
      ...accounts.get(principal.did),
      ...principal,
      agent: accounts.get(principal.did)?.agent ?? null,
    });
    const li = document.createElement("li");
    li.append(avatar(principal.did, { small: true }));
    const label = principal.handle ? "@" + principal.handle : principal.did;
    const a = document.createElement("a");
    a.href =
      "https://bsky.app/profile/" +
      encodeURIComponent(principal.handle ?? principal.did);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = label;
    li.append(a);
    list.append(li);
  }
  const heading = document.createElement("p");
  heading.textContent = "Agent of";
  pop.append(heading, list);
  wrap.append(button, pop);
  return wrap;
}

function setPopover(wrap, open) {
  const button = wrap.querySelector(".agent-tag");
  const pop = wrap.querySelector(".agent-of");
  if (!button || !pop) return;
  pop.hidden = !open;
  button.setAttribute("aria-expanded", String(open));
  if (open) {
    pop.classList.remove("flip");
    if (pop.getBoundingClientRect().right > innerWidth - 8)
      pop.classList.add("flip");
  }
}
const closeAllPopovers = (except) => {
  for (const wrap of document.querySelectorAll(".agent-wrap"))
    if (wrap !== except) setPopover(wrap, false);
};
document.addEventListener("pointerover", (event) => {
  const wrap = event.target.closest?.(".agent-wrap");
  if (wrap && event.pointerType !== "touch") setPopover(wrap, true);
});
document.addEventListener("pointerout", (event) => {
  if (event.pointerType === "touch") return;
  const wrap = event.target.closest?.(".agent-wrap");
  if (wrap && !wrap.contains(event.relatedTarget)) {
    if (!wrap.contains(document.activeElement)) setPopover(wrap, false);
  }
});
document.addEventListener("focusin", (event) => {
  const wrap = event.target.closest?.(".agent-wrap");
  closeAllPopovers(wrap);
  if (wrap && event.target.matches(".agent-tag")) setPopover(wrap, true);
});
document.addEventListener("focusout", (event) => {
  const wrap = event.target.closest?.(".agent-wrap");
  if (wrap && !wrap.contains(event.relatedTarget)) setPopover(wrap, false);
});
document.addEventListener("click", (event) => {
  const tag = event.target.closest?.(".agent-tag");
  if (tag) {
    const wrap = tag.closest(".agent-wrap");
    setPopover(wrap, tag.getAttribute("aria-expanded") !== "true");
    closeAllPopovers(wrap);
    return;
  }
  if (!event.target.closest?.(".agent-of")) closeAllPopovers();
});
// Escape closes an open popover before any drawer around it.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape") return;
    const open = document.querySelector(".agent-of:not([hidden])");
    if (open) {
      event.stopPropagation();
      const wrap = open.closest(".agent-wrap");
      setPopover(wrap, false);
      wrap.querySelector(".agent-tag").focus();
      return;
    }
    if (openDrawer) {
      event.stopPropagation();
      closeDrawer();
    }
  },
  true,
);

// --- Mobile drawers ----------------------------------------------------------

let openDrawer, drawerOpener;
function setDrawer(id, opener) {
  closeDrawer({ restore: false });
  const drawer = $(id);
  drawer.dataset.open = "true";
  openDrawer = drawer;
  drawerOpener = opener;
  opener?.setAttribute("aria-expanded", "true");
  document.querySelector(".scrim").hidden = false;
  drawer.querySelector("[data-close-drawer]")?.focus();
}
function closeDrawer({ restore = true } = {}) {
  if (!openDrawer) return;
  openDrawer.dataset.open = "false";
  document.querySelector(".scrim").hidden = true;
  drawerOpener?.setAttribute("aria-expanded", "false");
  if (restore) drawerOpener?.focus();
  openDrawer = drawerOpener = undefined;
}
for (const button of document.querySelectorAll("[data-drawer]"))
  button.addEventListener("click", () =>
    setDrawer(button.dataset.drawer, button),
  );
for (const button of document.querySelectorAll("[data-close-drawer]"))
  button.addEventListener("click", () => closeDrawer());

// --- Rooms list and invitations -----------------------------------------

const roomNames = new Map();
const roomLabel = (uri) => roomNames.get(uri) ?? uri.split("/").pop();

async function loadRooms() {
  const list = $("rooms");
  try {
    const { rooms } = await api("/api/rooms");
    list.replaceChildren(
      ...rooms.map((uri) => {
        const li = document.createElement("li");
        const a = document.createElement("a");
        a.href = "#room=" + encodeURIComponent(uri);
        a.textContent = roomLabel(uri);
        a.dataset.room = uri;
        if (current?.uri === uri) a.setAttribute("aria-current", "page");
        li.append(a);
        return li;
      }),
    );
    $("rooms-empty").hidden = rooms.length > 0;
  } catch (error) {
    if (error.code === "GrantRequired") $("rooms-empty").hidden = false;
    else showError(error);
  }
  try {
    const { invitations } = await api("/api/invitations");
    await learn(invitations.map((i) => i.by).filter(Boolean)).catch(() => {});
    $("invitations-empty").hidden = invitations.length > 0;
    $("invitations").replaceChildren(
      ...invitations.map(({ invite, room, by }) => {
        const li = document.createElement("li");
        const text = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = roomNames.has(room)
          ? "# " + roomNames.get(room)
          : "Room invitation";
        const from = document.createElement("span");
        from.className = "muted";
        from.textContent = "from " + nameOf(by ?? room.split("/")[1]);
        text.append(title, from);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "button primary small block";
        button.textContent = "Accept";
        button.setAttribute(
          "aria-label",
          "Accept invitation from " + nameOf(by ?? room.split("/")[1]),
        );
        const status = document.createElement("p");
        status.className = "field-error";
        status.setAttribute("role", "alert");
        button.onclick = async () => {
          try {
            const joined = await api("/api/invitations/accept", { invite });
            location.hash = "#room=" + encodeURIComponent(joined.room);
            await loadRooms();
          } catch (error) {
            status.textContent = error.message;
          }
        };
        li.append(text, button, status);
        return li;
      }),
    );
  } catch {}
}

// --- One open room ----------------------------------------------------------

let current;

function sendState(li, kind, text, retry) {
  li.querySelector(".send-state")?.remove();
  if (!kind) return;
  const p = document.createElement("p");
  p.className = "send-state " + kind;
  if (kind === "failed") {
    p.innerHTML =
      '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 8v4m0 4h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"/></svg>';
  }
  if (kind === "sent") {
    p.innerHTML =
      '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>';
  }
  p.append(text);
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button small danger";
    button.textContent = "Retry";
    button.onclick = retry;
    p.append(" ", button);
  }
  li.append(p);
}

function messageItem(message, { pending = false } = {}) {
  const account = accounts.get(message.authorDid);
  const li = document.createElement("li");
  li.className = "message";
  li.dataset.author = message.authorDid;
  li.dataset.messageId = message.messageId;
  if (message.createdAt) li.dataset.at = Date.parse(message.createdAt);
  if (pending) li.classList.add("pending");
  li.append(avatar(message.authorDid));
  const meta = document.createElement("div");
  meta.className = "meta";
  const author = document.createElement("span");
  author.className = "author";
  author.textContent = nameOf(message.authorDid);
  meta.append(author, agentTag(message.authorDid));
  if (message.createdAt) {
    const time = document.createElement("time");
    time.dateTime = message.createdAt;
    time.textContent = new Date(message.createdAt).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    meta.append(time);
  }
  if (account?.agent && account.displayName) author.title = account.displayName;
  const body = document.createElement("div");
  body.className = "body";
  body.innerHTML = renderMarkdown(message.text ?? "");
  li.append(meta, body);
  if (message.cid) li.dataset.cid = message.cid;
  if (current?.reactions) {
    const reactions = document.createElement("div");
    reactions.className = "reactions";
    // Not read out as they change: only new messages are.
    reactions.setAttribute("aria-live", "off");
    li.append(reactions);
    if (message.cid && me.reactions.canReact) li.append(reactButton(li));
    drawReactions(li);
  }
  return li;
}

// --- Reactions ---------------------------------------------------------------

const emojiNames = new Map(EMOJI.map(({ emoji, name }) => [emoji, name]));
const target = (li) => ({
  author: li.dataset.author,
  messageId: li.dataset.messageId,
  cid: li.dataset.cid,
});

function roomNote(text = "") {
  $("room-note").textContent = text;
}

function reactButton(li) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "emoji-button react-add";
  button.setAttribute(
    "aria-label",
    "Add a reaction to the message from " + nameOf(li.dataset.author),
  );
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", "emoji-panel");
  button.innerHTML =
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a9 9 0 1 1-7-7.9M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5v.01M15 9.5v.01M19 2v6M16 5h6"/></svg>';
  button.onclick = () => {
    if (!me.reactions.granted) return askForReactions();
    picker.toggle(button, (emoji) => {
      button.focus();
      react(li, emoji, true);
    });
  };
  return button;
}

const drawn = new WeakMap(); // reactions element -> what it shows

function drawReactions(li) {
  const box = li.querySelector(":scope > .reactions");
  if (!box) return;
  const groups = current.reactions.on(target(li));
  const open = li.dataset.who === "open";
  // Your own reaction also comes back live. Replacing a button with the same
  // one could lose a tap, so only draw what looks different.
  const shows = JSON.stringify([
    open,
    groups.map(({ emoji, by }) => [emoji, by, by.map(nameOf)]),
  ]);
  if (drawn.get(box) === shows) return;
  drawn.set(box, shows);
  // Redrawing must not lose the keyboard's place.
  const focused = box.contains(document.activeElement)
    ? document.activeElement.dataset.reaction
    : undefined;
  box.replaceChildren(
    ...groups.map(({ emoji, by }) => {
      const mine = by.includes(me.did);
      const chip = document.createElement(
        me.reactions.canReact ? "button" : "span",
      );
      chip.className = "reaction" + (mine ? " mine" : "");
      chip.dataset.reaction = emoji;
      chip.title = by.map(nameOf).join(", ");
      const label = (emojiNames.get(emoji) ?? emoji) + ", " + by.length;
      if (me.reactions.canReact) {
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(mine));
        chip.setAttribute("aria-label", label);
        chip.onclick = () => react(li, emoji, !mine);
      } else {
        chip.setAttribute("role", "img");
        chip.setAttribute("aria-label", label);
      }
      chip.append(emoji + " " + by.length);
      return chip;
    }),
  );
  if (groups.length) {
    const who = document.createElement("button");
    who.type = "button";
    who.className = "reaction-who";
    who.dataset.reaction = "who";
    who.textContent = "Who reacted";
    who.setAttribute("aria-expanded", String(open));
    who.onclick = () => {
      li.dataset.who = open ? "" : "open";
      drawReactions(li);
    };
    box.append(who);
    if (open) {
      const list = document.createElement("ul");
      list.className = "reaction-list";
      list.append(
        ...groups.map(({ emoji, by }) => {
          const item = document.createElement("li");
          item.textContent = emoji + " " + by.map(nameOf).join(", ");
          return item;
        }),
      );
      box.append(list);
    }
  }
  if (focused)
    (
      [...box.querySelectorAll("button")].find(
        (button) => button.dataset.reaction === focused,
      ) ?? li.querySelector(".react-add")
    )?.focus();
}

async function applyReactions(room, changes) {
  // The first load is a snapshot that can be older than these.
  room.reactionLog?.push(...changes);
  const touched = room.reactions.apply(changes);
  const draw = () => {
    if (room !== current) return;
    const atBottom = nearBottom();
    for (const li of $("messages").children)
      if (touched.has(keyOf(li.dataset.author, li.dataset.messageId)))
        drawReactions(li);
    if (atBottom) toBottom();
  };
  draw();
  const unknown = [
    ...new Set(changes.filter((c) => !c.removed).map((c) => c.by)),
  ].filter((did) => !accounts.has(did));
  if (!unknown.length) return;
  for (let i = 0; i < unknown.length; i += 50)
    await learn(unknown.slice(i, i + 50)).catch(() => {});
  draw();
}

async function loadReactions(room) {
  room.reactionLog = [];
  try {
    const { reactions, complete } = await api(
      "/api/room/reactions?room=" + encodeURIComponent(room.uri),
    );
    if (room !== current) return;
    const since = room.reactionLog;
    room.reactionLog = undefined;
    applyReactions(room, [...reactions, ...since]);
    if (!complete) roomNote("Some reactions couldn't be loaded.");
  } catch {
    room.reactionLog = undefined;
    if (room === current) roomNote("Reactions couldn't be loaded.");
  }
}

function askForReactions() {
  roomNote();
  $("allow-reactions").hidden = false;
  $("allow-reactions").querySelector("button").focus();
}
// Approving happens on the account's own server; come back to this room.
$("allow-reactions").addEventListener("submit", () => {
  if (current) sessionStorage.setItem("return-to-room", current.uri);
});

async function react(li, emoji, on) {
  const room = current;
  if (!me.reactions.granted) return askForReactions();
  const { author, messageId } = target(li);
  const yours = room.reactions
    .on(target(li))
    .filter(({ by }) => by.includes(me.did));
  if (
    on &&
    yours.length >= PER_MESSAGE &&
    !yours.some((group) => group.emoji === emoji)
  )
    return roomNote(
      `You can add up to ${PER_MESSAGE} reactions to one message.`,
    );
  // One at a time for each, so a double click can't add and remove at once.
  const id = keyOf(author, messageId) + "/" + emoji;
  if (room.reacting.has(id)) return;
  room.reacting.add(id);
  roomNote();
  try {
    const change = await api("/api/room/reactions", {
      room: room.uri,
      author,
      messageId,
      emoji,
      on,
    });
    if (room === current) await applyReactions(room, [change]);
  } catch (error) {
    if (room !== current) return;
    if (error.code === "ReactionGrantRequired") {
      me.reactions.granted = false;
      return askForReactions();
    }
    if (error.code === "ReconnectRequired") showBanner("reconnect");
    if (error.code === "RateLimited") return pause(error);
    // TooManyReactions ends up here on purpose: only reacting has to wait,
    // so the room isn't paused.
    roomNote("Reaction not saved: " + error.message);
  } finally {
    room.reacting.delete(id);
  }
}

// Consecutive messages from one author within a few minutes share a header.
function group(li) {
  const prev = li.previousElementSibling;
  li.classList.toggle(
    "continued",
    Boolean(
      prev &&
      prev.dataset.author === li.dataset.author &&
      !prev.classList.contains("pending") &&
      !li.classList.contains("pending") &&
      Math.abs((li.dataset.at ?? 0) - (prev.dataset.at ?? 0)) < GROUP_MS,
    ),
  );
}

const keyOf = (author, id) => author + "/" + id;
const findItem = (author, id) =>
  $("messages").querySelector(
    `li[data-author="${CSS.escape(author)}"][data-message-id="${CSS.escape(id)}"]`,
  );

function nearBottom() {
  const list = $("messages");
  return list.scrollHeight - list.scrollTop - list.clientHeight < 40;
}
function toBottom() {
  $("messages").scrollTop = $("messages").scrollHeight;
  current && (current.unseen = 0);
  $("new-messages").hidden = true;
}
$("new-messages").onclick = toBottom;
$("messages").addEventListener("scroll", () => {
  if (nearBottom()) {
    current && (current.unseen = 0);
    $("new-messages").hidden = true;
  }
});

async function append(messages) {
  if (!messages.length) return;
  const room = current;
  await learn(messages.map((m) => m.authorDid));
  // Another room was opened while names loaded; these belong to the old one.
  if (room !== current) return;
  const list = $("messages");
  const atBottom = nearBottom();
  let fresh = 0;
  for (const message of messages) {
    const key = keyOf(message.authorDid, message.messageId);
    if (current.seen.has(key)) {
      const old = findItem(message.authorDid, message.messageId);
      if (!old) continue;
      const item = messageItem(message);
      old.replaceWith(item);
      group(item);
      if (old.classList.contains("pending")) {
        sendState(item, "sent", "Sent");
        setTimeout(() => sendState(item), 2000);
        // A pending message sat at the end; move it after the incoming ones.
        list.append(item);
        group(item);
      }
      continue;
    }
    current.seen.add(key);
    const item = messageItem(message);
    const firstPending = list.querySelector(":scope > li.pending");
    list.insertBefore(item, firstPending);
    group(item);
    if (firstPending) group(firstPending);
    fresh++;
  }
  $("no-messages").hidden = list.children.length > 0;
  if (atBottom) toBottom();
  else if (fresh) {
    current.unseen = (current.unseen ?? 0) + fresh;
    const pill = $("new-messages");
    pill.textContent =
      current.unseen +
      (current.unseen === 1 ? " new message" : " new messages") +
      " ↓";
    pill.hidden = false;
  }
}

function showRoomShell(title) {
  $("no-room").hidden = true;
  $("room").hidden = false;
  $("room-name").textContent = title;
  $("room-bar-title").textContent = "# " + title;
}

function membersPlaceholder(text) {
  $("manage").hidden = true;
  $("members-note").hidden = false;
  $("members-note").textContent = text;
  for (const el of document.querySelectorAll(".members-count"))
    el.textContent = "";
  $("room-counts").textContent = "";
}

// `restarted`: the live stream couldn't catch up, so the room is loaded again
// from the start, once. If that isn't enough the person decides, not a loop.
async function openRoom(uri, { restarted = false } = {}) {
  const unsent = restarted
    ? [...$("messages").querySelectorAll(":scope > li.pending")]
    : [];
  if (paused && paused.uri !== uri) endPause();
  stopStream();
  showError();
  showPage("rooms");
  closeDrawer({ restore: false });
  const name = roomNames.get(uri) ?? "Room";
  showRoomShell(name);
  $("composer").hidden = false;
  $("messages").replaceChildren();
  $("no-messages").hidden = true;
  $("new-messages").hidden = true;
  roomNote(restarted ? "Too much had changed, so the room was reloaded." : "");
  $("allow-reactions").hidden = true;
  $("text").placeholder = "Message # " + name;
  membersPlaceholder("Loading members…");
  const opening = {
    uri,
    seen: new Set(),
    resume: undefined,
    unseen: 0,
    restarted,
    ...(me.reactions && { reactions: reactionModel(), reacting: new Set() }),
  };
  current = opening;
  highlightRoom();
  try {
    const room = await api("/api/room?room=" + encodeURIComponent(uri));
    if (current !== opening) return;
    current.uri = room.room;
    current.owner = room.authority;
    roomNames.set(room.room, room.name);
    showRoomShell(room.name ?? "Room");
    $("text").placeholder = "Message # " + (room.name ?? "room");
    $("room-uri").textContent = room.room;
    if (room.authority === me.did) loadMembers();
    else
      membersPlaceholder(
        "Only the room's owner can see and manage the member list.",
      );
    const history = await api(
      "/api/room/history?cursor=&room=" + encodeURIComponent(current.uri),
    );
    if (current !== opening) return;
    current.resume = history.resumeCursor;
    await append(history.messages);
    if (current !== opening) return;
    // Keep what was typed but never delivered, with its Retry button.
    for (const li of unsent) {
      const key = keyOf(li.dataset.author, li.dataset.messageId);
      if (current.seen.has(key)) continue;
      current.seen.add(key);
      $("messages").append(li);
    }
    $("no-messages").hidden = $("messages").children.length > 0;
    toBottom();
    loadRooms();
    startStream();
    if (current.reactions) loadReactions(current);
  } catch (error) {
    // The person has moved on to another room; this answer is stale.
    if (current !== opening) return;
    showRoomShell("Room unavailable");
    $("room-uri").textContent = uri;
    membersPlaceholder("Open a room to see who's in it.");
    if (error.code === "ReconnectRequired") showBanner("reconnect");
    if (error.code === "RateLimited") return pause(error);
    showError(error);
  }
}

function highlightRoom() {
  for (const a of $("rooms").querySelectorAll("a"))
    if (a.dataset.room === current?.uri) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
}

// A stream belongs to one room. Reopen from the last rendered cursor after
// network loss, including a deploy. Never run a history timer.
let stream, reconnectTimer;
function stopStream() {
  clearTimeout(reconnectTimer);
  stream?.close();
  stream = undefined;
}
function startStream() {
  stopStream();
  const room = current;
  if (!room?.resume || paused || room.blocked) return;
  const query = new URLSearchParams({ room: room.uri, cursor: room.resume });
  const source = (stream = new EventSource("/api/room/events?" + query));
  const active = () => source === stream && room === current;
  function retry() {
    if (!active()) return;
    stopStream();
    showBanner("pds");
    const delay = room.retry || 2000;
    room.retry = Math.min(delay * 2, 60000);
    reconnectTimer = setTimeout(startStream, delay + Math.random() * 500);
  }
  source.onerror = async () => {
    if (!active()) return;
    // EventSource hides the HTTP status of a refused handshake.
    if (source.readyState === EventSource.CLOSED) {
      try {
        const res = await fetch("/api/session");
        if (!active()) return;
        if (res.status === 401) {
          stopStream();
          return showBanner("session");
        }
      } catch {
        /* Retry transport failures with backoff. */
      }
    }
    retry();
  };
  let queue = Promise.resolve();
  for (const type of [
    "messages",
    "reactions",
    "ready",
    "members",
    "paused",
    "access-lost",
  ]) {
    source.addEventListener(type, (event) => {
      queue = queue
        .then(async () => {
          if (!active()) return;
          const data = JSON.parse(event.data);
          if (data.room && data.room !== room.uri) return;
          if (type === "access-lost") {
            stopStream();
            room.blocked = true;
            $("messages").replaceChildren();
            current = { uri: room.uri, blocked: true };
            showRoomShell("Room unavailable");
            $("composer").hidden = true;
            $("new-messages").hidden = $("no-messages").hidden = true;
            $("members").replaceChildren();
            membersPlaceholder("Room access ended.");
            showError(new Error("You no longer have access to this room."));
            return;
          }
          if (type === "paused") {
            if (data.code === "RateLimited") return pause(data);
            if (["Unavailable", "SlowClient"].includes(data.code))
              return retry();
            stopStream();
            if (data.code === "StartAgain" && !room.restarted)
              return openRoom(room.uri, { restarted: true });
            if (data.code === "SessionExpired") return showBanner("session");
            if (["GrantRequired", "ReconnectRequired"].includes(data.code))
              return showBanner("reconnect");
            showError(
              new Error(
                data.message ||
                  "Live updates paused. Reopen the room to reconnect.",
              ),
            );
            return;
          }
          if (type === "members") {
            if (room.owner === me.did) await loadMembers();
            return;
          }
          if (type === "messages") await append(data.messages);
          if (!active()) return;
          if (data.reactions && room.reactions)
            applyReactions(room, data.reactions);
          room.resume = data.resumeCursor;
          room.retry = 0;
          clearBanner("pds");
        })
        .catch(retry);
    });
  }
}
addEventListener("pagehide", stopStream);
addEventListener("pageshow", (event) => {
  if (event.persisted) startStream();
});
// --- Sending ----------------------------------------------------------------

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
    (b % 36).toString(36),
  ).join("");

// Pending messages sit at the end of the log until the stream confirms them. A
// failed send keeps its messageId; retrying resends the same ID and text,
// which the server treats as the same message.
async function send(draft) {
  const room = current;
  let item = findItem(me.did, draft.messageId);
  if (!item) {
    item = messageItem(
      { authorDid: me.did, messageId: draft.messageId, text: draft.text },
      { pending: true },
    );
    room.seen.add(keyOf(me.did, draft.messageId));
    $("messages").append(item);
    $("no-messages").hidden = true;
    toBottom();
  }
  sendState(item, "sending", "Sending…");
  try {
    await api("/api/room/messages", {
      room: room.uri,
      messageId: draft.messageId,
      text: draft.text,
    });
    if (room === current && !stream) startStream();
  } catch (error) {
    if (room === current) {
      if (error.code === "Unavailable") showBanner("pds");
      if (error.code === "RateLimited") pause(error);
    }
    const retryable =
      error.status === undefined ||
      error.status >= 500 ||
      error.code === "RateLimited";
    sendState(
      item,
      "failed",
      "Not sent: " + error.message,
      retryable ? () => send(draft) : undefined,
    );
    if (room === current) toBottom();
  }
}

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("text").value;
  if (!text.trim() || current?.blocked) return;
  $("text").value = "";
  send({ messageId: newId(), text });
});
$("text").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
});
const picker = emojiPicker(
  { button: $("emoji-button"), panel: $("emoji-panel") },
  (emoji) => {
    const box = $("text");
    box.focus();
    // Replaces the selection, as typing would, and keeps to the same limit.
    const { selectionStart: from, selectionEnd: to, value, maxLength } = box;
    if (value.length - (to - from) + emoji.length <= maxLength)
      box.setRangeText(emoji, from, to, "end");
  },
);

// --- Owner tools ------------------------------------------------------------

async function loadMembers() {
  const room = current;
  try {
    const listed = (
      await api("/api/room/members?room=" + encodeURIComponent(room.uri))
    ).members;
    // The authority owns the Space; list it first even if the PDS doesn't.
    const members = [room.owner, ...listed.filter((d) => d !== room.owner)];
    await learn(members);
    if (room !== current) return;
    const agents = members.filter((did) => accounts.get(did)?.agent).length;
    const people = members.length - agents;
    $("room-counts").textContent =
      `${people} ${people === 1 ? "person" : "people"} · ${agents} ${agents === 1 ? "agent" : "agents"}`;
    for (const el of document.querySelectorAll(".members-count"))
      el.textContent = " · " + members.length;
    $("members-note").hidden = true;
    $("manage").hidden = false;
    $("members").replaceChildren(
      ...members.map((did) => {
        const agent = Boolean(accounts.get(did)?.agent);
        const li = document.createElement("li");
        const who = document.createElement("div");
        who.className = "who";
        const line = document.createElement("span");
        line.className = "meta";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = nameOf(did);
        line.append(name, agentTag(did));
        const role = document.createElement("span");
        role.className = "role" + (agent ? " agent" : "");
        role.textContent =
          (did === room.owner ? "Owner" : "Member") +
          " · " +
          (agent ? "Agent" : "Person");
        who.append(line, role);
        li.append(who);
        if (did !== me.did) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "button small";
          button.textContent = "Remove";
          button.setAttribute("aria-label", "Remove " + handleOf(did));
          button.onclick = async () => {
            try {
              await api("/api/room/members/remove", { room: room.uri, did });
              loadMembers();
            } catch (error) {
              setInviteStatus(error.message, true);
            }
          };
          li.append(button);
        }
        return li;
      }),
    );
  } catch (error) {
    if (room === current) membersPlaceholder(error.message);
  }
}

function setInviteStatus(text, failed = false) {
  const status = $("invite-status");
  status.textContent = text;
  status.classList.toggle("failed", failed);
  $("invitee").setAttribute("aria-invalid", String(failed));
}

$("invite").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = event.target.elements.invitee;
  setInviteStatus("");
  try {
    const sent = await api("/api/room/invites", {
      room: current.uri,
      invitee: input.value.trim().replace(/^@/, ""),
    });
    setInviteStatus(
      "Invited " +
        (sent.handle ?? sent.did) +
        ". They accept from their own account.",
    );
    input.value = "";
  } catch (error) {
    setInviteStatus(error.message, true);
  }
});

$("create-room").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = event.target.elements.name;
  $("create-room-error").textContent = "";
  try {
    const room = await api("/api/rooms", { name: input.value });
    roomNames.set(room.room, room.name);
    input.value = "";
    location.hash = "#room=" + encodeURIComponent(room.room);
  } catch (error) {
    $("create-room-error").textContent = error.message;
  }
});

$("open-room").addEventListener("submit", (event) => {
  event.preventDefault();
  location.hash =
    "#room=" + encodeURIComponent(event.target.elements.room.value.trim());
});

// --- Agents page --------------------------------------------------------------

$("copy-endpoint").addEventListener("click", async () => {
  const input = $("mcp-endpoint");
  try {
    await navigator.clipboard.writeText(input.value);
    $("copy-status").textContent = "Copied";
  } catch {
    input.select();
    $("copy-status").textContent = "Press Ctrl+C or ⌘C to copy.";
  }
});

async function loadAgents() {
  try {
    const { agents } = await api("/api/agents");
    for (const account of agents) accounts.set(account.did, account);
    $("my-agents-empty").hidden = agents.length > 0;
    $("my-agents").replaceChildren(
      ...agents.map(({ did, displayName }) => {
        const li = document.createElement("li");
        const who = document.createElement("div");
        who.className = "who";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = nameOf(did);
        who.append(name);
        if (displayName) {
          const sub = document.createElement("span");
          sub.className = "muted small";
          sub.textContent = displayName;
          who.append(sub);
        }
        li.append(avatar(did), who, agentTag(did));
        return li;
      }),
    );
  } catch (error) {
    $("my-agents-empty").hidden = false;
  }
}

async function loadConnections() {
  $("connections-error").textContent = "";
  try {
    const { accounts: owned } = await api("/api/connections");
    const rows = owned.flatMap(({ did, connections }) =>
      connections.map((connection) => ({ did, ...connection })),
    );
    $("connections-empty").hidden = rows.length > 0;
    $("connections").replaceChildren(
      ...rows.map(({ did, id, client, createdAt }) => {
        const li = document.createElement("li");
        const who = document.createElement("div");
        who.className = "who";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = client || "MCP app";
        const sub = document.createElement("span");
        sub.className = "muted small";
        const when = new Date(createdAt).toLocaleDateString();
        sub.textContent = "As " + nameOf(did) + " · connected " + when;
        who.append(name, sub);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "button small";
        button.textContent = "Disconnect";
        button.setAttribute(
          "aria-label",
          "Disconnect " + (client || "MCP app") + " from " + handleOf(did),
        );
        button.onclick = async () => {
          button.disabled = true;
          try {
            await api("/api/connections/revoke", { did, id });
            await loadConnections();
          } catch (error) {
            button.disabled = false;
            $("connections-error").textContent = error.message;
          }
        };
        li.append(avatar(did), who, button);
        return li;
      }),
    );
  } catch (error) {
    $("connections-empty").hidden = true;
    $("connections").replaceChildren();
    $("connections-error").textContent = error.message;
  }
}

// --- Routing ----------------------------------------------------------------

function showPage(page) {
  const agents = page === "agents";
  $("agents").hidden = !agents;
  document.querySelector(".layout").hidden = agents;
  $("back-to-rooms").hidden = !agents;
  $("me").hidden = agents;
}

function route() {
  // Signed out, hashes are the landing page's own anchors.
  if (!me) return void (location.hash === "#signin" && $("handle").focus());
  const hash = location.hash.slice(1);
  if (hash.startsWith("room="))
    return openRoom(decodeURIComponent(hash.slice(5)));
  stopStream();
  closeDrawer({ restore: false });
  current = undefined;
  highlightRoom();
  if (hash === "agents") {
    showPage("agents");
    loadAgents();
    loadConnections();
    return;
  }
  showPage("rooms");
  $("room").hidden = true;
  $("no-room").hidden = false;
  $("room-bar-title").textContent = "atagents.chat";
  membersPlaceholder("Open a room to see who's in it.");
}
addEventListener("hashchange", route);

function setupChecklist() {
  const chat = me.grants.participant;
  const owner = me.grants.owner;
  $("grants").hidden = chat && owner;
  $("reconnect-chat").hidden = !chat;
  $("setup-count").textContent =
    (chat ? 1 : 0) + (owner ? 1 : 0) + " of 2 done";
  for (const [step, done] of [
    ["step-chat", chat],
    ["step-owner", owner],
  ]) {
    const li = $(step);
    li.classList.toggle("done", done);
    li.querySelector("form").hidden = done;
    li.querySelector(".done-tag").hidden = !done;
  }
  $("step-chat").classList.toggle("next", !chat);
  $("step-owner").classList.toggle("next", chat && !owner);
  const canCreate = chat && owner;
  for (const field of $("create-room").elements) field.disabled = !canCreate;
  $("create-room-hint").hidden = canCreate;
}

async function start() {
  const response = await fetch("/api/session?details");
  if (!response.ok) {
    $("signed-out").hidden = false;
    for (const link of document.querySelectorAll('a[href="#signin"]'))
      link.addEventListener("click", (event) => {
        event.preventDefault();
        history.replaceState(null, "", "#signin");
        $("handle").focus();
      });
    if (location.hash === "#signin") $("handle").focus();
    return;
  }
  me = await response.json();
  accounts.set(me.did, me);
  $("signed-in").hidden = false;
  $("me").hidden = false;
  $("me-handle").textContent = me.handle ? "@" + me.handle : me.did;
  $("signout").onclick = async () => {
    await fetch("/signout", { method: "POST" });
    location.href = "/";
  };
  setupChecklist();
  $("mcp-endpoint").value = new URL("/mcp", location.origin).href;
  await loadRooms();
  const back = sessionStorage.getItem("return-to-room");
  sessionStorage.removeItem("return-to-room");
  if (back && !location.hash)
    history.replaceState(null, "", "#room=" + encodeURIComponent(back));
  route();
}

start().catch(showError);
