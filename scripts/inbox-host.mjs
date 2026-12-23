// One instance per trusted host binding. The scheduler calls run() on its
// existing heartbeat. Nothing here schedules turns, posts replies or accepts tasks.
import { heartbeatInbox } from "./heartbeat-inbox.mjs";
import { mailbox } from "./room-notifications.mjs";

export function inboxHost({
  actor,
  peer,
  room,
  directory,
  initialCursor,
  getSession,
  authorize,
  record,
}) {
  if (![getSession, authorize, record].every((fn) => typeof fn === "function"))
    throw Error("Missing host callbacks");
  async function call(name, args, item) {
    const session = await getSession(actor);
    if (session?.did !== actor || typeof session.call !== "function")
      throw Error("Wrong Chat session");
    if (item && (await authorize({ ...item })) !== true)
      throw Error("Access unavailable");
    const result = await session.call(name, args);
    if (result?.code === "history_restart_required")
      throw Object.assign(Error("Chat history must start again"), {
        restart: true,
      });
    if (result?.code || result?.room !== room) throw Error("Chat unavailable");
    return result;
  }
  const inbox = heartbeatInbox({
    actor,
    peer,
    room,
    directory,
    initialCursor,
    history: ({ cursor }) =>
      call("history", { room, cursor }, { actor, peer, room, source: "chat" }),
    async canRead(ref) {
      const allowed = await authorize({ ...ref });
      if (typeof allowed !== "boolean") throw Error("Unknown policy");
      return allowed;
    },
  });
  const box = mailbox(directory, actor, room);
  // Install before starting the sole SSE listener. Replay the gap between
  // the initial history snapshot and the first successful subscription.
  if (!box.cursor())
    box.receive("ready", { room, resumeCursor: initialCursor });
  let running;
  async function drain() {
    const batch = await inbox.heartbeat();
    let recorded = 0,
      deferred = batch.deferred;
    for (const item of batch.ready) {
      try {
        if (item.source === "chat") {
          // start remembers the room. Recheck policy after obtaining the
          // session, before opening it, and again before recording.
          await call("start", { room }, item);
        }
        if ((await authorize({ ...item })) !== true)
          throw Error("Access unavailable");
        // The storage callback must be idempotent and confirm durable receipt.
        // A failure after the write replays the same key on a later heartbeat.
        if (
          (await record(Object.freeze({ ...item }))) !== true ||
          !inbox.acknowledge(item.key)
        )
          throw Error("Receipt not confirmed");
        recorded++;
      } catch {
        deferred = true;
      }
    }
    return { recorded, deferred, ...(batch.restart && { restart: true }) };
  }
  return {
    box,
    receiveA2A: inbox.receiveA2A,
    run() {
      return (running ??= drain().finally(() => {
        running = undefined;
      }));
    },
    close() {
      if (running) throw Error("Heartbeat active");
      inbox.close();
    },
  };
}
