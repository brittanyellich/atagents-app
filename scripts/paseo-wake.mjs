// Offline adapter only. The public build has synthetic pins, no credentials,
// network client, daemon discovery, environment overrides or entry point.
import { createHash, randomBytes } from "node:crypto";
import { EventSourceParserStream } from "eventsource-parser/stream";

const target = Object.freeze({
  serverId: "offline-test-server",
  agentId: "offline-test-agent",
});
const prompt = "Verify the pinned test message once. Do not reply.";
const room =
  "at:space/did:plc:cccccccccccccccccccccccc/chat.atagents.roomSpace/trial";
const sender = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const account = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const ttl = 30 * 60 * 1000;
const hash = (value) => createHash("sha256").update(value).digest("hex");

function safe(state) {
  return (
    state?.agentId === target.agentId &&
    state.serverId === target.serverId &&
    state.idle === true &&
    state.writeTools === false &&
    state.autoApprove === false &&
    state.permissionPending === false &&
    state.readOnly === true
  );
}

function candidate(event) {
  if (
    event.event !== "new-message" ||
    event.id !== undefined ||
    Buffer.byteLength(event.data) > 1024
  )
    return;
  let data;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }
  if (
    data?.sender !== sender ||
    data.room !== room ||
    data.sender === account ||
    Object.keys(data).length !== 4 ||
    typeof data.rkey !== "string" ||
    !/^[a-z0-9]{1,64}$/.test(data.rkey) ||
    typeof data.cid !== "string" ||
    !/^bafy[a-z2-7]{55}$/.test(data.cid)
  )
    return;
  return Object.freeze({ author: sender, rkey: data.rkey, cid: data.cid });
}

// The awakened agent's separate, read-only verifier. Never expose this
// capability to the listener. The reader must enforce current membership.
export async function verifyOnce(receipt, readRoomMessage) {
  try {
    const { author, rkey, cid } = receipt;
    if (author !== sender || receipt.room !== room) return "no match";
    const row = await readRoomMessage({ room, author, rkey, cid });
    if (
      row?.author === sender &&
      row.room === room &&
      row.cid === cid &&
      row.rkey === rkey &&
      typeof row.text === "string" &&
      hash(row.text) === receipt.nonceHash
    )
      return "verified";
  } catch {}
  return "no match";
}

// db is a private on-disk SQLite connection reserved for this trial.
// Only the INSERT winner owns the source. Even a crash before ready burns
// the arm. The second unique index prevents tuple reuse across trial builds.
export async function runOfflineWake({
  db,
  source,
  host,
  showNonce,
  signal,
  now = Date.now,
}) {
  const family = source.family;
  const bound = () =>
    source.scope === "chat:events" &&
    source.account === account &&
    source.room === room &&
    typeof family === "string" &&
    Boolean(family) &&
    source.family === family &&
    source.refresh === false;
  if (!bound()) return "blocked";
  if (
    db.isTransaction ||
    !db
      .prepare("PRAGMA database_list")
      .all()
      .some((row) => row.name === "main" && row.file)
  )
    return "blocked";
  const trial = "offline-v1";
  db.exec(
    "CREATE TABLE IF NOT EXISTS wake_trials (trial TEXT PRIMARY KEY, claim TEXT UNIQUE)",
  );
  if (
    !db
      .prepare("INSERT OR IGNORE INTO wake_trials(trial) VALUES (?)")
      .run(trial).changes
  )
    return "spent";
  const start = now();
  const expires = start + ttl;
  const controller = new AbortController();
  const kill = () => controller.abort();
  const timer = setTimeout(kill, ttl);
  signal.addEventListener("abort", kill, { once: true });
  let reader,
    revocation,
    turns = 0;
  const current = () => {
    const time = now();
    return (
      !signal.aborted &&
      !controller.signal.aborted &&
      time >= start &&
      time < expires
    );
  };
  // Cleanup gets its own short deadline even when the trial was killed.
  const revoke = () =>
    (revocation ??= new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(false), 5000);
      Promise.resolve()
        .then(() => source.revoke(family, AbortSignal.timeout(5000)))
        .then(
          (evidence) =>
            evidence?.serverDenied === true && evidence.family === family,
          () => false,
        )
        .then(resolve)
        .finally(() => clearTimeout(timeout));
    }));
  const streamStop = new AbortController();
  const cancel = () => {
    streamStop.abort();
    void reader?.cancel().catch(() => {});
    void revoke();
  };
  controller.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (!current() || !safe(host.snapshot(target))) return "blocked";
    const stream = source.open(streamStop.signal);
    reader = stream
      .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
      .pipeThrough(
        new EventSourceParserStream({
          maxBufferSize: 2048,
          onError: "terminate",
        }),
      )
      .getReader();
    let nonceHash;
    while (current()) {
      const { value: event, done } = await reader.read();
      if (done || !current()) break;
      if (!nonceHash) {
        if (
          event.event !== "ready" ||
          event.id !== undefined ||
          event.data !== JSON.stringify({ room })
        )
          break;
        const nonce = randomBytes(32).toString("base64url");
        nonceHash = hash(nonce);
        showNonce(nonce);
        continue;
      }
      if (event.event !== "new-message") break;
      const ref = candidate(event);
      if (!ref) continue;
      const claim = hash(JSON.stringify([ref.author, ref.rkey, ref.cid]));
      if (
        db
          .prepare(
            "UPDATE OR IGNORE wake_trials SET claim=? WHERE trial=? AND claim IS NULL",
          )
          .run(claim, trial).changes !== 1
      )
        break;
      // Stop accepting frames before the first await. Never retry any dispatch.
      streamStop.abort();
      void reader.cancel().catch(() => {});
      if (
        !(await revoke()) ||
        !bound() ||
        !current() ||
        !safe(host.snapshot(target)) ||
        ++turns !== 1
      )
        break;
      const receipt = Object.freeze({ ...ref, room, nonceHash });
      // This trusted host boundary must atomically refuse a busy or unsafe
      // session. The local receipt is separate from the Paseo tool arguments.
      const cancelled = new Promise((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(null), {
          once: true,
        }),
      );
      const result = await Promise.race([
        cancelled,
        host.dispatchIfIdle(
          Object.freeze({ ...target, prompt, notifyOnFinish: false }),
          receipt,
          controller.signal,
        ),
      ]);
      return current() &&
        result?.agentId === target.agentId &&
        result.serverId === target.serverId &&
        result.claim === claim &&
        ["verified", "no match"].includes(result.outcome)
        ? result.outcome
        : "review";
    }
  } catch {
    /* Never log errors carrying credentials or frame data. */
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
    kill();
    await revoke();
  }
  return turns ? "review" : "blocked";
}
