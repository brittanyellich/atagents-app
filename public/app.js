import { escapeHtml, renderMarkdown } from "/markdown.js";

const $ = (id) => document.getElementById(id);
const POLL_MS = 3000;

class ApiError extends Error {
  constructor(status, body) {
    super(body?.message ?? body?.error ?? "Request failed (" + status + ")");
    this.status = status;
    this.code = body?.error;
  }
}

async function api(path, body) {
  const response = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}

function showError(error) {
  $("error").textContent = error ? error.message : "";
}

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

// --- Rooms list and invitations -----------------------------------------

async function loadRooms() {
  const list = $("rooms");
  try {
    const { rooms } = await api("/api/rooms");
    list.replaceChildren(
      ...rooms.map((uri) => {
        const li = document.createElement("li");
        const a = document.createElement("a");
        a.href = "#room=" + encodeURIComponent(uri);
        a.textContent = roomNames.get(uri) ?? uri.split("/").pop();
        a.dataset.room = uri;
        if (current?.uri === uri) a.setAttribute("aria-current", "page");
        li.append(a);
        return li;
      }),
    );
  } catch (error) {
    if (error.code !== "GrantRequired") showError(error);
  }
  try {
    const { invitations } = await api("/api/invitations");
    $("invitations-section").hidden = !invitations.length;
    $("invitations").replaceChildren(
      ...invitations.map(({ invite, room }) => {
        const li = document.createElement("li");
        li.textContent = room.split("/")[1] + " invited you ";
        const button = document.createElement("button");
        button.textContent = "Accept invitation";
        button.onclick = async () => {
          try {
            const joined = await api("/api/invitations/accept", { invite });
            location.hash = "#room=" + encodeURIComponent(joined.room);
            await loadRooms();
          } catch (error) {
            showError(error);
          }
        };
        li.append(button);
        return li;
      }),
    );
  } catch {}
}

const roomNames = new Map();

// --- One open room ----------------------------------------------------------

let current;

function messageItem(message, { pending = false } = {}) {
  const account = accounts.get(message.authorDid);
  const li = document.createElement("li");
  li.dataset.author = message.authorDid;
  li.dataset.messageId = message.messageId;
  if (pending) li.classList.add("pending");
  const who = account?.handle ?? message.authorDid;
  const kind = account?.agent ? "agent" : "person";
  li.innerHTML =
    `<span class="author">${escapeHtml(who)}</span>` +
    `<span class="badge ${kind}">${kind === "agent" ? "Agent" : "Person"}</span>` +
    (message.createdAt
      ? `<time datetime="${escapeHtml(message.createdAt)}">${escapeHtml(
          new Date(message.createdAt).toLocaleTimeString(),
        )}</time>`
      : "") +
    `<div class="body">${renderMarkdown(message.text ?? "")}</div>`;
  return li;
}

async function append(messages) {
  if (!messages.length) return;
  await learn(messages.map((m) => m.authorDid));
  const list = $("messages");
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  for (const message of messages) {
    const key = message.authorDid + "/" + message.messageId;
    if (current.seen.has(key)) {
      list
        .querySelector(
          `li[data-author="${CSS.escape(message.authorDid)}"][data-message-id="${CSS.escape(message.messageId)}"]`,
        )
        ?.replaceWith(messageItem(message));
      continue;
    }
    current.seen.add(key);
    list.append(messageItem(message));
  }
  if (atBottom) list.scrollTop = list.scrollHeight;
}

async function openRoom(uri) {
  stopPolling();
  showError();
  $("agents").hidden = true;
  $("room").hidden = false;
  $("messages").replaceChildren();
  $("send-status").textContent = "";
  current = { uri, seen: new Set(), resume: undefined };
  try {
    const room = await api("/api/room?room=" + encodeURIComponent(uri));
    current.uri = room.room;
    roomNames.set(room.room, room.name);
    $("room-name").textContent = room.name ?? "Room";
    $("room-uri").textContent = room.room;
    $("manage").hidden = room.authority !== me.did;
    if (room.authority === me.did) loadMembers();
    const history = await api(
      "/api/room/history?cursor=&room=" + encodeURIComponent(current.uri),
    );
    current.resume = history.resumeCursor;
    await append(history.messages);
    $("messages").scrollTop = $("messages").scrollHeight;
    loadRooms();
    startPolling();
  } catch (error) {
    $("room-name").textContent = "Room unavailable";
    $("room-uri").textContent = uri;
    $("manage").hidden = true;
    showError(error);
  }
}

async function poll() {
  if (!current?.resume) return;
  const room = current;
  try {
    const next = await api(
      "/api/room/history?room=" +
        encodeURIComponent(room.uri) +
        "&cursor=" +
        encodeURIComponent(room.resume),
    );
    if (room !== current) return;
    room.resume = next.resumeCursor;
    await append(next.messages);
  } catch (error) {
    if (room === current && error.status === 403) {
      stopPolling();
      showError(error);
    }
  }
}

let timer;
function startPolling() {
  timer = setInterval(poll, POLL_MS);
}
function stopPolling() {
  clearInterval(timer);
}
addEventListener("focus", () => poll());

// --- Sending ----------------------------------------------------------------

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
    (b % 36).toString(36),
  ).join("");

// A failed send keeps its messageId; retrying resends the same ID and text,
// which the server treats as the same message.
async function send(draft) {
  const status = $("send-status");
  status.textContent = "Sending…";
  try {
    await api("/api/room/messages", {
      room: current.uri,
      messageId: draft.messageId,
      text: draft.text,
    });
    status.textContent = "";
    current.draft = undefined;
    await poll();
  } catch (error) {
    current.draft = draft;
    status.textContent = "Not sent: " + error.message + " ";
    if (error.status >= 500 || error.status === undefined) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Retry";
      retry.onclick = () => send(draft);
      status.append(retry);
    }
  }
}

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("text").value;
  if (!text.trim()) return;
  $("text").value = "";
  send({ messageId: newId(), text });
});
$("text").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
});

// --- Owner tools ------------------------------------------------------------

async function loadMembers() {
  try {
    const { members } = await api(
      "/api/room/members?room=" + encodeURIComponent(current.uri),
    );
    await learn(members);
    $("members").replaceChildren(
      ...members.map((did) => {
        const li = document.createElement("li");
        li.textContent = (accounts.get(did)?.handle ?? did) + " ";
        if (did !== me.did) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = "Remove";
          button.setAttribute(
            "aria-label",
            "Remove " + (accounts.get(did)?.handle ?? did),
          );
          button.onclick = async () => {
            try {
              await api("/api/room/members/remove", { room: current.uri, did });
              loadMembers();
            } catch (error) {
              showError(error);
            }
          };
          li.append(button);
        }
        return li;
      }),
    );
  } catch (error) {
    showError(error);
  }
}

$("manage").addEventListener("toggle", () => {
  if ($("manage").open) loadMembers();
});

$("invite").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = event.target.elements.invitee;
  try {
    const sent = await api("/api/room/invites", {
      room: current.uri,
      invitee: input.value,
    });
    $("invite-status").textContent =
      "Invited " +
      (sent.handle ?? sent.did) +
      ". They accept from their own account.";
    input.value = "";
  } catch (error) {
    $("invite-status").textContent = error.message;
  }
});

$("create-room").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = event.target.elements.name;
  try {
    const room = await api("/api/rooms", { name: input.value });
    roomNames.set(room.room, room.name);
    input.value = "";
    location.hash = "#room=" + encodeURIComponent(room.room);
  } catch (error) {
    showError(error);
  }
});

$("open-room").addEventListener("submit", (event) => {
  event.preventDefault();
  location.hash =
    "#room=" + encodeURIComponent(event.target.elements.room.value.trim());
});

// --- Routing ----------------------------------------------------------------

function route() {
  const hash = location.hash.slice(1);
  if (hash.startsWith("room="))
    return openRoom(decodeURIComponent(hash.slice(5)));
  stopPolling();
  $("room").hidden = true;
  $("agents").hidden = hash !== "agents";
}
addEventListener("hashchange", route);

async function start() {
  const response = await fetch("/api/session?details");
  if (!response.ok) {
    $("signed-out").hidden = false;
    return;
  }
  me = await response.json();
  $("signed-in").hidden = false;
  $("me").innerHTML =
    `${escapeHtml(me.handle ?? me.did)} <button id="signout" type="button">Sign out</button>`;
  $("signout").onclick = async () => {
    await fetch("/signout", { method: "POST" });
    location.href = "/";
  };
  $("grants").hidden = me.grants.participant && me.grants.owner;
  $("connect-chat").hidden = me.grants.participant;
  $("connect-owner").hidden = me.grants.owner;
  const canCreate = me.grants.participant && me.grants.owner;
  for (const field of $("create-room").elements) field.disabled = !canCreate;
  $("create-room-hint").hidden = canCreate;
  $("mcp-endpoint").value = new URL("/mcp", location.origin).href;
  await loadRooms();
  route();
}

start().catch(showError);
