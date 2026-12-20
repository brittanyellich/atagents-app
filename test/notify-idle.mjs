import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { streamEvents } from "../src/events.js";
import { listen } from "../scripts/notify-only.mjs";

test(
  "idle loopback stream survives three minutes without messages",
  { timeout: 200000 },
  async (t) => {
    let checks = 0,
      armed = false,
      beats = 0;
    const room = "fixture";
    const server = createServer((req, res) => {
      const write = res.write.bind(res);
      res.write = (chunk, ...args) => {
        if (chunk === ": keepalive\n\n") beats++;
        const accepted = write(chunk, ...args);
        if (chunk === ": keepalive\n\n" && beats === 1) {
          setTimeout(() => res.emit("drain"), 100);
          return false;
        }
        return accepted;
      };
      void streamEvents(
        {
          subscribe: async ({ send }) => {
            send("ready", { room });
            return () => {};
          },
        },
        req,
        res,
        {
          identifiersOnly: true,
          authorized: async () => {
            checks++;
            return true;
          },
        },
      );
    });
    server.listen(0, "127.0.0.1");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    await once(server, "listening");
    const stop = new AbortController();
    const response = await fetch("http://127.0.0.1:" + server.address().port, {
      signal: stop.signal,
    });
    const timer = setTimeout(() => stop.abort(), 181000);
    t.after(() => clearTimeout(timer));
    await assert.rejects(
      listen(
        response,
        { room },
        () => {},
        { hint: () => assert.fail() },
        stop.signal,
        () => {
          armed = true;
        },
      ),
      () => stop.signal.aborted,
    );
    assert(armed && checks >= 7 && beats >= 7);
    t.diagnostic(JSON.stringify({ checks, beats }));
  },
);
