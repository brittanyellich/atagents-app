// Standalone manual trial. No runtime SDK, agent tools, daemon or token store.
import { pauseCode } from "../src/event-pause.js";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  lstatSync,
  realpathSync,
  readFileSync,
  openSync,
  closeSync,
  constants,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { EventSourceParserStream } from "eventsource-parser/stream";

const origin = "https://atagents.chat",
  scope = "chat:events";
const nonce = () => randomBytes(32).toString("base64url");
const hash = (x) => createHash("sha256").update(x).digest("hex");
const valid = (x) => typeof x === "string" && /^[\w-]{43}$/.test(x);
function check(ok) {
  if (!ok) throw Error("Trial stopped");
}

function secure(path, dir = false) {
  const st = lstatSync(path);
  check(
    realpathSync(path) === path &&
      st.uid === process.getuid() &&
      (dir ? st.isDirectory() : st.isFile() && st.nlink === 1) &&
      (st.mode & 0o7777) === (dir ? 0o700 : 0o600),
  );
}
export function reserve(dir) {
  secure(dir, true);
  const file = join(dir, "once.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    check(!lstatSync(file + suffix, { throwIfNoEntry: false }));
  closeSync(
    openSync(
      file,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    ),
  );
  secure(file);
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE attempt (id INTEGER PRIMARY KEY, started INTEGER, hint TEXT, denied INTEGER); INSERT INTO attempt VALUES (1,unixepoch(),NULL,NULL)",
    );
    return {
      hint: (d) =>
        db.prepare("UPDATE attempt SET hint=? WHERE hint IS NULL").run(d),
      denied: () => db.exec("UPDATE attempt SET denied=unixepoch()"),
      close: () => db.close(),
    };
  } catch (e) {
    db.close();
    throw e;
  }
}
export function pinsOk({ room, sender, account }) {
  const did = (x) => typeof x === "string" && /^did:plc:[a-z2-7]{24}$/.test(x);
  check(
    did(sender) &&
      did(account) &&
      sender !== account &&
      typeof room === "string" &&
      /^at:space\/did:plc:[a-z2-7]{24}\/chat\.atagents\.roomSpace\/[a-z0-9]{1,64}$/.test(
        room,
      ),
  );
}
export function callbackCode(method, host, url, redirect, state) {
  check(
    method === "GET" &&
      host === new URL(redirect).host &&
      url.startsWith("/cb?") &&
      !url.includes("#"),
  );
  const p = new URL(url, redirect).searchParams;
  const code = p.get("code");
  check(
    p.size === 2 &&
      p.get("state") === state &&
      code?.startsWith("evt.") &&
      valid(code.slice(4)),
  );
  return code;
}
async function authorize(room, signal, display) {
  const state = nonce(),
    verifier = nonce();
  const server = createServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const redirect = "http://127.0.0.1:" + server.address().port + "/cb";
    const metadata = {
      client_name: "Chat notify-only trial",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope,
    };
    const reg = await fetch(origin + "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(metadata),
      redirect: "error",
      signal,
    });
    check(reg.status === 201);
    const client = await reg.json();
    check(
      valid(client.client_id) &&
        client.token_endpoint_auth_method === "none" &&
        !client.client_secret &&
        client.redirect_uris?.length === 1 &&
        client.redirect_uris[0] === redirect,
    );
    const common = {
      client_id: client.client_id,
      redirect_uri: redirect,
      resource: origin + "/mcp",
    };
    const url =
      origin +
      "/authorize?" +
      new URLSearchParams({
        ...common,
        scope,
        room,
        state,
        response_type: "code",
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      });
    const code = await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(Error("Cancelled")), {
        once: true,
      });
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        try {
          const value = callbackCode(
            req.method,
            req.headers.host,
            req.url,
            redirect,
            state,
          );
          res.end("Return to the operator terminal.");
          resolve(value);
        } catch {
          res.writeHead(400).end();
        }
      });
      signal.throwIfAborted();
      display(url);
    });
    return {
      ...common,
      code,
      grant_type: "authorization_code",
      code_verifier: verifier,
    };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
const post = (path, data, signal) =>
  fetch(origin + path, {
    method: "POST",
    body: new URLSearchParams(data),
    redirect: "error",
    signal,
  });
export async function listen(
  response,
  pins,
  display,
  ledger,
  signal,
  arm,
  status = {},
) {
  status.code = "STREAM_RESPONSE";
  check(
    response.status === 200 &&
      response.headers.get("content-type")?.split(";")[0] ===
        "text/event-stream",
  );
  let heartbeat = false;
  status.code = "STREAM_READ";
  const frames = response.body
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .pipeThrough(
      new EventSourceParserStream({
        onComment: (value) => {
          if (value.trim() === "keepalive") heartbeat = true;
        },
        maxBufferSize: 4096,
        onError: "terminate",
      }),
    );
  let ready = false;
  for await (const frame of frames) {
    signal.throwIfAborted();
    status.code = "INVALID_FRAME";
    check(frame.id === undefined && frame.data.length < 1024);
    const data = JSON.parse(frame.data);
    if (frame.event === "paused") {
      const reason = pauseCode(data?.code);
      status.code = reason === "OTHER" ? "SERVER_PAUSED" : "SERVER_" + reason;
      check(false);
    }
    check(data.room === pins.room);
    if (!ready) {
      check(frame.event === "ready" && Object.keys(data).length === 1);
      ready = true;
      arm();
      status.code = "STREAM_READ";
      display(
        "Ready. Wait at least 10 seconds, then paste only the code on the next line.\n" +
          nonce(),
      );
      continue;
    }
    check(
      frame.event === "new-message" &&
        Object.keys(data).length === 4 &&
        typeof data.rkey === "string" &&
        /^[a-z0-9]{1,64}$/.test(data.rkey) &&
        typeof data.cid === "string" &&
        /^bafy[a-z2-7]{55}$/.test(data.cid),
    );
    status.code = "STREAM_READ";
    if (data.sender !== pins.sender) continue;
    const hint = [data.sender, data.rkey, data.cid];
    status.code = "HINT_SAVE";
    ledger.hint(hash(JSON.stringify(hint)));
    display("Hint " + JSON.stringify(hint));
    return;
  }
  status.code = heartbeat ? "EOF_AFTER_HEARTBEAT" : "EOF_NO_HEARTBEAT";
  check(false);
}
export async function trial(pins, ledger, signal, display, progress = {}) {
  progress.stage = "CONSENT";
  pinsOk(pins);
  const auth = await authorize(
    pins.room,
    AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    display,
  );
  signal.throwIfAborted();
  const start = Date.now();
  // Finish an in-flight exchange even on Ctrl-C so cleanup can revoke it.
  progress.stage = "TOKEN_EXCHANGE";
  const response = await post("/token", auth, AbortSignal.timeout(10000));
  check(response.status === 200);
  const grant = await response.json();
  const token = grant.access_token;
  check(typeof token === "string" && token.length > 0);
  const stream = (s) =>
    fetch(origin + "/mcp/events?" + new URLSearchParams({ room: pins.room }), {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: s,
    });
  let armed = false;
  let end = start;
  const controller = new AbortController();
  const status = { code: "INVALID_GRANT" };
  let deadline;
  try {
    check(
      grant.token_type === "Bearer" &&
        grant.scope === scope &&
        !("refresh_token" in grant) &&
        Number.isInteger(grant.expires_in) &&
        grant.expires_in <= 1800 &&
        token.startsWith("evt.") &&
        valid(token.slice(4)),
    );
    end += grant.expires_in * 1000;
    const remaining = end - Date.now() - 30000;
    check(remaining > 0);
    signal.throwIfAborted();
    deadline = AbortSignal.timeout(remaining);
    status.code = "STREAM_OPEN";
    const s = AbortSignal.any([signal, controller.signal, deadline]);
    await listen(
      await stream(s),
      pins,
      display,
      ledger,
      s,
      () => {
        armed = true;
      },
      status,
    );
  } catch {
    // Only local constants. Never echo errors, SSE fields, or abort reasons.
    const code = signal.aborted
      ? "CANCELLED"
      : deadline?.aborted
        ? "EXPIRY_GUARD"
        : status.code;
    progress.reported = true;
    display("Stop code " + code);
    throw Error("Trial stopped");
  } finally {
    progress.stage = "REVOCATION";
    controller.abort();
    const revoke = await post(
      "/revoke",
      { token, client_id: auth.client_id },
      AbortSignal.timeout(10000),
    );
    check(revoke.ok && armed && Date.now() < end);
    progress.stage = "DENIAL_CHECK";
    const denied = await stream(AbortSignal.timeout(10000));
    await denied.body?.cancel();
    check(denied.status === 401 && Date.now() < end);
    ledger.denied();
    display("Post-revoke HTTP 401 before expiry.");
  }
}
// Refuse inherited runtime options before touching pins or consuming a claim.
// This cannot undo a preload that ran before Node entered this module.
export function checkLaunch(env, execArgv) {
  check(!Object.hasOwn(env, "NODE_OPTIONS") && execArgv.length === 0);
}

async function main(progress) {
  checkLaunch(process.env, process.execArgv);
  check(
    process.argv.length === 3 &&
      process.argv[2] === "--notify-only" &&
      process.stdin.isTTY &&
      process.stdout.isTTY,
  );
  process.umask(0o077);
  const dir = join(
    homedir(),
    "Library",
    "Application Support",
    "ChatNotifyTrial",
  );
  secure(dir, true);
  const path = join(dir, "pins.json");
  secure(path);
  const pins = JSON.parse(readFileSync(path, "utf8"));
  pinsOk(pins);
  const stop = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const cancel = () => stop.abort();
  progress.stage = "RESERVATION";
  const ledger = reserve(dir);
  try {
    for (const sig of signals) process.on(sig, cancel);
    console.log(
      "Check the signing account and room before approving.",
      pins.account,
      pins.room,
    );
    await trial(
      pins,
      ledger,
      stop.signal,
      (line) => console.log(line),
      progress,
    );
  } finally {
    for (const sig of signals) process.off(sig, cancel);
    ledger.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const progress = { stage: "PREFLIGHT", reported: false };
  main(progress).catch(() => {
    if (!progress.reported) console.error("Stop code " + progress.stage);
    console.error(
      "Stopped. Verify revocation and cleanup manually. Do not retry.",
    );
    process.exitCode = 1;
  });
}
