// Operator-owned bindings only. The MCP resource never contains room identifiers.
import { listen, mailbox } from "./room-notifications.mjs";
import { parseRoom } from "../src/rooms.js";

export function chatSource({
  actor,
  rooms,
  directory,
  getSession,
  canRead,
  onUnavailable,
  stream = listen,
}) {
  if (
    !actor ||
    typeof actor !== "string" ||
    !Array.isArray(rooms) ||
    !rooms.length ||
    [getSession, canRead, onUnavailable].some((fn) => typeof fn !== "function")
  )
    throw Error("Missing Chat source binding");
  const bindings = new Map();
  for (const room of rooms) {
    if (
      typeof room !== "string" ||
      parseRoom(room).uri !== room ||
      bindings.has(room)
    )
      throw Error("Expected unique canonical rooms");
    bindings.set(room, mailbox(directory, actor, room));
  }
  let active;
  async function allowed(room) {
    try {
      return (await canRead(actor, room)) === true;
    } catch {
      return false;
    }
  }
  async function current(run, room, id) {
    if (!id || !run?.has(room)) return false;
    if (!(await allowed(room))) {
      run.get(room)?.();
      return false;
    }
    return (
      active === run && run.has(room) && bindings.get(room).pending() === id
    );
  }
  return {
    subscribe({ signal, onChange }) {
      if (active || signal.aborted) throw Error("Invalid Chat subscription");
      const run = new Map();
      active = run;
      signal.addEventListener(
        "abort",
        () => {
          run.clear();
          active = undefined;
        },
        { once: true },
      );
      for (const [room, box] of bindings) {
        const controller = new AbortController();
        run.set(room, stop);
        const live = () => active === run && run.has(room);
        function stop() {
          if (!live()) return;
          run.delete(room);
          controller.abort();
          Promise.resolve()
            .then(() => onUnavailable(room))
            .catch(() => {});
        }
        function emit() {
          const id = box.pending();
          if (id && live()) onChange({ id });
        }
        async function start() {
          if (!(await allowed(room)) || !live()) return stop();
          await stream({
            room,
            signal: AbortSignal.any([signal, controller.signal]),
            async getToken() {
              const session = await getSession(actor);
              if (
                !live() ||
                session?.did !== actor ||
                !session.token ||
                !(await allowed(room)) ||
                !live()
              )
                throw Error("Chat session unavailable");
              return session.token;
            },
            box: {
              cursor: box.cursor,
              receive(event, data) {
                if (!live()) return;
                const before = box.pending();
                box.receive(event, data);
                if (box.pending() !== before) emit();
              },
            },
            onReady: emit,
          });
        }
        start().then(stop, stop);
      }
    },
    async authorize(event) {
      const run = active;
      if (!run || !event?.id) return false;
      for (const room of run.keys()) {
        if (bindings.get(room).pending() === event.id)
          return current(run, room, event.id);
      }
      return false;
    },
    async read() {
      const run = active;
      if (run)
        for (const room of run.keys()) {
          if (await current(run, room, bindings.get(room).pending()))
            return { pending: true };
        }
      return { pending: false };
    },
  };
}
