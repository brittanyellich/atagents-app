// Host-side only. Route by configured account and mailbox, never by event data.
import { mailbox } from "./room-notifications.mjs";
import { parseRoom } from "../src/rooms.js";

export function chatWake({
  actor,
  rooms,
  directory,
  signal,
  canRead,
  processRoom,
}) {
  if (
    typeof actor !== "string" ||
    !actor ||
    !Array.isArray(rooms) ||
    !rooms.length ||
    !(signal instanceof AbortSignal) ||
    typeof canRead !== "function" ||
    typeof processRoom !== "function"
  )
    throw Error("Missing Chat wake binding");
  const boxes = new Map();
  for (const room of rooms) {
    if (
      typeof room !== "string" ||
      parseRoom(room).uri !== room ||
      boxes.has(room)
    )
      throw Error("Expected unique canonical rooms");
    boxes.set(room, mailbox(directory, actor, room));
  }
  let running,
    dirty = false;
  async function drain() {
    let deferred = false;
    // Do not spin on a failed notice when another room keeps changing.
    const failed = new Map();
    try {
      while (dirty && !signal.aborted) {
        dirty = false;
        for (const [room, box] of boxes) {
          if (signal.aborted) break;
          const notice = box.pending();
          if (!notice || failed.get(room) === notice) continue;
          try {
            if ((await canRead(actor, room)) !== true)
              throw Error("Unavailable");
            if (signal.aborted) break;
            if (box.pending() !== notice) {
              dirty = true;
              continue;
            }
            // Success means the host has durably advanced its history cursor.
            const done = await processRoom({ actor, room, signal });
            if (signal.aborted) break;
            if (done !== true) throw Error("Incomplete");
            if (!box.acknowledge(notice)) dirty = true;
          } catch {
            failed.set(room, notice);
            deferred = true;
          }
        }
      }
      return !signal.aborted && !deferred;
    } finally {
      running = undefined;
    }
  }
  function resume() {
    if (signal.aborted) return Promise.resolve(false);
    dirty = true;
    return (running ??= Promise.resolve().then(drain));
  }
  return {
    resume,
    notify(message) {
      if (
        message?.method !== "notifications/resources/updated" ||
        message.params?.uri !== "atagent://notifications"
      )
        return Promise.resolve(false);
      return resume();
    },
  };
}
