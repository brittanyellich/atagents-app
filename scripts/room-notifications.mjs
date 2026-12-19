// One long-lived listener per identity and room. The caller owns OAuth.
// Keep the delivery cursor and the read acknowledgement separate: a late
// acknowledgement must never erase a newer notification.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EventSourceParserStream } from "eventsource-parser/stream";

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}
function save(file, state) {
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}
export function mailbox(directory, actor, room) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = createHash("sha256")
    .update(JSON.stringify([actor, room]))
    .digest("hex");
  const file = join(directory, id + ".json");
  const ack = file + ".ack";
  return {
    cursor: () => read(file).cursor,
    pending() {
      const { notice } = read(file);
      return notice && notice !== read(ack).notice ? notice : undefined;
    },
    acknowledge(notice) {
      if (!notice || this.pending() !== notice) return false;
      save(ack, { notice });
      return true;
    },
    receive(event, data) {
      if (data.room !== room || !["ready", "pending"].includes(event)) return;
      const cursor = data.resumeCursor;
      if (typeof cursor !== "string" || !cursor)
        throw Error("Missing resume cursor");
      const prev = read(file);
      if (prev.cursor === cursor) return;
      save(file, {
        cursor,
        notice: event === "pending" ? randomUUID() : prev.notice,
      });
    },
  };
}

// No bearer in the URL. Never forward it to a redirect or remote HTTP.
export async function listen({
  room,
  box,
  getToken,
  sessionFetch,
  signal,
  origin = "https://atagents.chat",
  onReady = () => {},
}) {
  const url = new URL("/mcp/events", origin);
  if (
    url.origin !== "https://atagents.chat" &&
    !(url.protocol === "http:" && url.hostname === "127.0.0.1")
  )
    throw Error("Unexpected Chat origin");
  url.search = new URLSearchParams({ room, hints: "1" });
  let backoff = 2000;
  while (!signal?.aborted) {
    // A trusted transport can attach credentials without returning them here.
    const token = sessionFetch ? undefined : await getToken();
    if (!sessionFetch && !token) throw Error("Chat sign-in required");
    const cursor = box.cursor();
    const timeout = new AbortController();
    let timer;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), 75000);
    };
    let wait = 0;
    try {
      reset();
      const res = await (sessionFetch ?? fetch)(url, {
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, timeout.signal])
          : timeout.signal,
        headers: {
          ...(token ? { authorization: "Bearer " + token } : {}),
          accept: "text/event-stream",
          ...(cursor ? { "last-event-id": cursor } : {}),
        },
      });
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 429)
          wait =
            Math.max(60, Number(res.headers.get("retry-after")) || 0) * 1000;
        else if (res.status < 500)
          throw Error("Chat stream refused: " + res.status);
      } else {
        if (!res.headers.get("content-type")?.startsWith("text/event-stream"))
          throw Error("Expected a Chat stream");
        const stream = res.body
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(
            new EventSourceParserStream({
              onComment: reset,
              maxBufferSize: 1048576,
            }),
          );
        for await (const { event, data } of stream) {
          reset();
          const body = JSON.parse(data);
          if (event === "access-lost") throw Error("Room access ended");
          if (event === "paused") {
            if (body.code === "RateLimited")
              wait = (body.retryAfter || 60) * 1000;
            else if (!["Unavailable", "SlowClient"].includes(body.code))
              throw Error("Chat stream paused: " + body.code);
            break;
          }
          box.receive(event, body);
          if (event === "ready") {
            backoff = 2000;
            onReady();
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (
        !timeout.signal.aborted &&
        !(error instanceof TypeError && error.cause)
      )
        throw error;
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
    await delay(Math.max(backoff, wait), undefined, { signal }).catch((e) => {
      if (!signal?.aborted) throw e;
    });
    backoff = Math.min(60000, backoff * 2);
  }
}
