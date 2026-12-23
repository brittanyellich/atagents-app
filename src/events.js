import { pauseCode } from "./event-pause.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isValidDid } from "@atproto/syntax";
import { parseRoom, RoomError } from "./rooms.js";

// Push for open rooms. Nothing polls: a room's subscribers are read again
// only when something happened in it, coalesced per room:
//  - the room's authority calls com.atproto.space.notifySpaceUpdate on our
//    endpoint for any member's write, from any PDS (registered by carrying
//    `notify` on authorizeSpaceSync while the room has subscribers);
//  - this server's own sends and membership changes.
// Every delivery reads with the subscriber's own grant through a fresh
// admission (concurrent ones for the same actor and room share one), so a
// subscriber who stops being a member gets `access-lost`, never messages.

export const LIMITS = { perActor: 6, perActorRoom: 3 };
const COALESCE_MS = 1000;
// Space credentials last up to an hour, and the registration with them.
const RENEW_MS = 50 * 60_000;
const TOKEN_PREFIX = "v1.";

const STOPS = {
  InvalidCursor: "paused",
  // Reading again from this cursor can only fail again. Never restart from
  // an empty one here: that would replay old messages as new.
  StartAgain: "paused",
  NotMember: "access-lost",
  GrantRequired: "paused",
  ReconnectRequired: "paused",
  RateLimited: "paused",
};

export function createEvents({
  rooms,
  origin,
  secret,
  resolveHandle = async () => undefined,
  coalesceMs = COALESCE_MS,
  renewMs = RENEW_MS,
  limits = LIMITS,
}) {
  const subscribers = new Map(); // room -> Set<subscriber>
  const timers = new Map(); // room -> pending coalesced read
  const renewals = new Map(); // room -> renewal timer

  // A token names one room: HMAC of the canonical Space URI.
  const sign = (room) =>
    TOKEN_PREFIX +
    createHmac("sha256", secret)
      .update("atagents.chat notify\n" + room)
      .digest("base64url");
  function verify(space, token) {
    let room;
    try {
      room = parseRoom(space).uri;
    } catch {
      return undefined;
    }
    const want = Buffer.from(sign(room));
    const got = Buffer.from(String(token ?? ""));
    return got.length === want.length && timingSafeEqual(got, want)
      ? room
      : undefined;
  }

  const count = (test) => {
    let n = 0;
    for (const set of subscribers.values())
      for (const sub of set) if (test(sub)) n++;
    return n;
  };

  function schedule(room, delay = coalesceMs) {
    if (!subscribers.get(room)?.size || timers.has(room)) return;
    const timer = setTimeout(() => {
      timers.delete(room);
      for (const sub of subscribers.get(room) ?? []) deliver(sub);
    }, delay);
    timer.unref?.();
    timers.set(room, timer);
  }

  // Before the credential (and the registration with it) lapses, read once
  // more so the admission renews it. Only while someone is subscribed.
  function renewLater(room) {
    clearTimeout(renewals.get(room));
    const timer = setTimeout(() => {
      renewals.delete(room);
      schedule(room, 0);
    }, renewMs);
    timer.unref?.();
    renewals.set(room, timer);
  }

  let stopping = false;

  function stop(sub, event, data) {
    if (sub.identifiersOnly) {
      data = { code: event === "access-lost" ? "MEMBERSHIP" : data.code };
      event = "paused";
    }
    if (sub.closed) return;
    sub.send(event, data);
    remove(sub);
    sub.close();
  }

  function remove(sub) {
    if (sub.closed) return;
    sub.closed = true;
    const set = subscribers.get(sub.room);
    set?.delete(sub);
    if (!set?.size) {
      subscribers.delete(sub.room);
      clearTimeout(timers.get(sub.room));
      timers.delete(sub.room);
      clearTimeout(renewals.get(sub.room));
      renewals.delete(sub.room);
    }
  }

  function emit(sub, event, data, id) {
    if (sub.closed) return;
    if (sub.send(event, data, id) === false)
      stop(sub, "paused", { room: sub.room, code: "SlowClient" });
  }

  function failure(sub, error) {
    const code = error instanceof RoomError ? error.code : "Unavailable";
    const kind = STOPS[code];
    if (kind === "access-lost")
      return stop(sub, "access-lost", { room: sub.room, reason: "not-member" });
    const data = {
      room: sub.room,
      code: kind ? code : "Unavailable",
      ...(error?.retryAfter && { retryAfter: error.retryAfter }),
    };
    // Unavailable keeps the stream: the next notification tries again.
    if (kind) stop(sub, "paused", data);
    else emit(sub, "paused", data);
  }

  const mentions = (sub, text) =>
    typeof text === "string" &&
    (text.includes(sub.actor) ||
      (sub.handle && text.toLowerCase().includes("@" + sub.handle)));

  // One read at a time per subscriber; a notification during it reads again.
  async function deliver(sub) {
    if (sub.closed) return;
    if (sub.busy) return void (sub.dirty = true);
    sub.busy = true;
    try {
      do {
        sub.dirty = false;
        if (sub.identifiersOnly && !(await sub.authorized().catch(() => false)))
          return stop(sub, "paused", { code: "DELIVERY_AUTH" });
        let page;
        try {
          page = await (sub.pilotRooms ?? rooms).history(sub.actor, sub.room, {
            cursor: sub.cursor ?? "",
            ...(sub.identifiersOnly && { identifiersOnly: true }),
            ...(sub.reactions && { reactions: true }),
          });
        } catch (error) {
          if (sub.identifiersOnly)
            return stop(sub, "paused", { code: "HISTORY" });
          return failure(sub, error);
        }
        if (sub.closed) return;
        if (sub.authorized && !(await sub.authorized().catch(() => false))) {
          return stop(sub, "paused", {
            room: sub.room,
            code: sub.identifiersOnly ? "HISTORY_AUTH" : "ReconnectRequired",
          });
        }
        if (sub.closed) return;
        renewLater(sub.room);
        const fresh = !sub.cursor;
        sub.cursor = page.resumeCursor;
        if (sub.identifiersOnly) {
          // No history on open. Only an in-memory watermark, never a client cursor.
          if (!sub.cursor || page.room !== sub.room)
            return stop(sub, "paused", { code: "WATERMARK" });
          if (fresh) {
            if (sub.flow?.pending) await sub.flow.pending;
            emit(sub, "ready", { room: sub.room });
            continue;
          }
          for (const {
            authorDid: sender,
            messageId: rkey,
            cid,
          } of page.messages) {
            if (sub.closed) return;
            if (
              sender === sub.actor ||
              typeof sender !== "string" ||
              !isValidDid(sender) ||
              typeof rkey !== "string" ||
              !/^[a-z0-9]{1,64}$/.test(rkey) ||
              typeof cid !== "string" ||
              !/^bafy[a-z2-7]{55}$/.test(cid)
            )
              continue;
            do {
              if (sub.flow?.pending) await sub.flow.pending;
              if (sub.closed) return;
              try {
                await rooms.checkEventMember(sub.actor, sub.room);
              } catch {
                return stop(sub, "paused", { code: "MEMBERSHIP" });
              }
              if (!(await sub.authorized().catch(() => false)))
                return stop(sub, "paused", { code: "DELIVERY_REAUTH" });
            } while (sub.flow?.pending);
            emit(sub, "new-message", { room: sub.room, sender, rkey, cid });
          }
          continue;
        }
        if (fresh) {
          sub.readied = true;
          emit(
            sub,
            "ready",
            { room: sub.room, resumeCursor: sub.cursor },
            sub.cursor,
          );
          continue;
        }
        const others = page.messages.filter((m) => m.authorDid !== sub.actor);
        const shown = sub.hints
          ? []
          : sub.agent && !sub.all
            ? others.filter((m) => mentions(sub, m.text))
            : page.messages;
        // Every event that carries something also moves the cursor on. One
        // too big for the client's buffer ends the stream, and without a
        // cursor the client would come back for the same event forever.
        const reactions = sub.reactions ? (page.reactions ?? []) : [];
        if (shown.length || reactions.length)
          emit(
            sub,
            shown.length ? "messages" : "reactions",
            {
              room: sub.room,
              ...(shown.length && { messages: shown }),
              ...(reactions.length && { reactions }),
              resumeCursor: sub.cursor,
            },
            sub.cursor,
          );
        const hidden =
          others.length - shown.filter((m) => m.authorDid !== sub.actor).length;
        if (sub.hints && hidden)
          emit(
            sub,
            "pending",
            { room: sub.room, count: hidden, resumeCursor: sub.cursor },
            sub.cursor,
          );
        for (const change of sub.members.splice(0))
          emit(sub, "members", change);
        if (!sub.readied) {
          sub.readied = true;
          emit(
            sub,
            "ready",
            { room: sub.room, resumeCursor: sub.cursor },
            sub.cursor,
          );
        }
      } while (sub.dirty && !sub.closed);
    } finally {
      sub.busy = false;
    }
  }

  return {
    // The endpoint and room-bound token an admission carries to register for
    // (or renew) notifications, only while the room has subscribers.
    registration(room) {
      return subscribers.get(room)?.size
        ? { endpoint: origin, token: sign(room) }
        : undefined;
    },

    confirm({ space, token, challenge } = {}) {
      if (typeof challenge !== "string" || challenge.length > 512) return;
      return verify(space, token) && challenge;
    },

    // An authority's notifySpaceUpdate. Any update means "read again": a
    // write, a removed repo, a deleted Space (the admission then fails), or
    // an expired registration (the admission renews it).
    update({ space, token, update } = {}) {
      const room = verify(space, token);
      if (!room || !update || typeof update !== "object") return false;
      schedule(room);
      return true;
    },

    // The single Chat container handles both logout and live subscriptions.
    // Stop only the matching grant family or browser session, even at idle.
    disconnect(connection) {
      if (!connection) return;
      for (const set of subscribers.values()) {
        for (const sub of set)
          if (sub.connection === connection)
            stop(sub, "paused", {
              room: sub.room,
              code: sub.identifiersOnly
                ? "DISCONNECTED"
                : sub.agent
                  ? "ReconnectRequired"
                  : "SessionExpired",
            });
      }
    },

    changed(room, { change, did, invite }) {
      if (change === "message") return schedule(room);
      for (const sub of [...(subscribers.get(room) ?? [])]) {
        if ((change === "removed" || change === "left") && sub.actor === did) {
          stop(sub, "access-lost", { room, reason: change });
          continue;
        }
        const owner = sub.actor === parseRoom(room).authority;
        // Pending invitations are the owner's business only.
        if (change === "invited" && !owner) continue;
        // Held until the subscriber's next fresh read succeeds.
        if (sub.hints || sub.identifiersOnly) continue;
        sub.members.push({
          room,
          change,
          did,
          ...(owner && invite && { invite }),
        });
      }
      schedule(room);
    },

    // `send(event, data, id)` writes one SSE event and returns false when the
    // client's buffer is full; `close()` ends the response.
    async subscribe({
      actor,
      room: roomUri,
      cursor,
      agent,
      all,
      connection,
      pilotRooms,
      authorized,
      hints,
      identifiersOnly,
      reactions,
      flow,
      send,
      close,
      onSubscribed,
    }) {
      if (stopping) {
        close();
        return () => {};
      }
      const room = parseRoom(roomUri).uri;
      if (
        count((s) => s.actor === actor) >= limits.perActor ||
        count((s) => s.actor === actor && s.room === room) >=
          limits.perActorRoom
      )
        throw new RoomError("TooManyStreams", "Too many open streams.");
      const sub = {
        actor,
        room,
        cursor: typeof cursor === "string" && cursor ? cursor : undefined,
        agent: Boolean(agent),
        all: !agent || Boolean(all),
        connection,
        pilotRooms,
        authorized,
        hints: Boolean(agent && hints),
        reactions: Boolean(reactions && !agent && !identifiersOnly),
        identifiersOnly,
        flow,
        members: [],
        send,
        close,
      };
      // Counted from here, before anything is awaited.
      if (!subscribers.has(room)) subscribers.set(room, new Set());
      subscribers.get(room).add(sub);
      onSubscribed?.(() => remove(sub));
      if (agent && !sub.hints && !sub.all && !identifiersOnly)
        sub.handle = (
          await resolveHandle(actor).catch(() => undefined)
        )?.toLowerCase();
      if (sub.closed) return () => {};
      // The first read registers for notifications; with a cursor it is the
      // one catch-up.
      await deliver(sub);
      return () => remove(sub);
    },

    // Ends every stream without `paused`, which tells clients to stop: these
    // should reconnect, to the process that replaces this one.
    shutdown() {
      stopping = true;
      for (const set of [...subscribers.values()])
        for (const sub of [...set]) {
          remove(sub);
          sub.close();
        }
    },

    size: () => count(() => true),
  };
}

const KEEPALIVE_MS = 25_000;
const MAX_STREAM_MS = 30 * 60_000;
const flag = (value) => value === "1" || value === "true";

// One SSE response for `actor`. The cursor comes from `cursor` or, on an
// automatic reconnect, Last-Event-ID (every event's id is a resumeCursor).
export async function streamEvents(
  events,
  req,
  res,
  {
    actor,
    agent,
    connection,
    authorized,
    pilotRooms,
    identifiersOnly,
    reactions,
  },
) {
  const query = req.query ?? {};
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });
  const flow = {};
  let done = false;
  let unsubscribe;
  const close = () => {
    if (done) return;
    done = true;
    flow.release?.();
    clearInterval(keepalive);
    clearTimeout(lifetime);
    unsubscribe?.();
    res.end();
  };
  // A false write accepted the frame. Never resend it or queue more hints.
  function write(chunk) {
    if (res.write(chunk) !== false) return true;
    if (!identifiersOnly) return false;
    if (flow.pending) return true;
    const { promise, resolve } = Promise.withResolvers();
    flow.pending = promise;
    const release = () => {
      clearTimeout(timer);
      res.off("drain", release);
      flow.pending = flow.release = undefined;
      resolve();
    };
    const timer = setTimeout(() => pause("SlowClient"), 15000);
    timer.unref?.();
    flow.release = release;
    res.once("drain", release);
    return true;
  }
  function pause(reason) {
    if (done) return;
    const code = pauseCode(reason);
    console.warn("event-stream paused " + code);
    // The terminal frame is bounded and ends the response even under pressure.
    res.write("event: paused\ndata: " + JSON.stringify({ code }) + "\n\n");
    close();
  }
  function send(event, data, id) {
    if (done) return false;
    if (identifiersOnly && event === "paused") {
      pause(data.code);
      return true;
    }
    return write(
      (id ? "id: " + id + "\n" : "") +
        "event: " +
        event +
        "\ndata: " +
        JSON.stringify(data) +
        "\n\n",
    );
  }
  let checking = false;
  const keepalive = setInterval(async () => {
    if (pilotRooms || identifiersOnly) {
      if (checking) return;
      checking = true;
      const ok = await authorized().catch(() => false);
      checking = false;
      if (done) return;
      if (!ok) return identifiersOnly ? pause("KEEPALIVE_AUTH") : close();
    }
    if (!flow.pending && write(": keepalive\n\n") === false) close();
  }, KEEPALIVE_MS);
  keepalive.unref?.();
  // Streams end now and then so a new deploy takes over; the client
  // reconnects with Last-Event-ID and gets one catch-up.
  // Reconnect before MCP token expiry so the client can refresh its token.
  const remaining = req.auth?.expiresAt
    ? req.auth.expiresAt * 1000 - Date.now() - 15000
    : MAX_STREAM_MS;
  const lifetime = setTimeout(
    close,
    Math.max(1, Math.min(MAX_STREAM_MS, remaining)),
  );
  lifetime.unref?.();
  res.on("close", () => {
    clearTimeout(lifetime);
    close();
  });
  try {
    write(": stream\n\n");
    if (flow.pending) await flow.pending;
    if (done) return;
    unsubscribe = await events.subscribe({
      flow,
      actor,
      room: typeof query.room === "string" ? query.room : undefined,
      cursor:
        req.get?.("last-event-id") ||
        (typeof query.cursor === "string" ? query.cursor : undefined),
      agent,
      all: flag(query.all),
      connection,
      pilotRooms,
      authorized,
      hints: flag(query.hints),
      reactions,
      identifiersOnly,
      send,
      close,
      // A client gone during setup is removed at once, not after it.
      onSubscribed: (remove) => {
        unsubscribe = remove;
        if (done) remove();
      },
    });
    if (done) unsubscribe();
  } catch (error) {
    if (identifiersOnly) return pause("SUBSCRIBE");
    send("paused", {
      code: error instanceof RoomError ? error.code : "Unavailable",
      message: error instanceof RoomError ? error.message : undefined,
    });
    close();
  }
}
