import { createPrivateKey } from "node:crypto";
import { readFileSync, watch, mkdirSync } from "node:fs";
import { join } from "node:path";
import { irisPhone } from "../scripts/iris-phone.mjs";
import { irisInbox } from "../scripts/iris-inbox.mjs";
import { privatePath, receiptPolicy } from "./policy.mjs";
import { confirmInPrivatePaseo } from "./terminal.mjs";

// The listener writes the private delivery cursor. Wake the existing inbox
// on its atomic mailbox rename. No scheduler and no new history poll.
export async function operate({
  home,
  out,
  socket,
  signal,
  phoneFactory = irisPhone,
  report,
}) {
  privatePath(home, true);
  const directory = join(home, "mailbox");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  privatePath(directory, true);
  const key = createPrivateKey(
    readFileSync(privatePath(join(home, "host.pem"))),
  );
  const policy = receiptPolicy(home, out);
  const local = new AbortController();
  const stop = () => local.abort();
  const lifetime = AbortSignal.any([signal, local.signal]);
  let host,
    phone,
    watcher,
    pinWatch,
    timer,
    draining,
    dirty = false;
  function run() {
    if (lifetime.aborted) return;
    dirty = true;
    if (draining) return;
    draining = (async () => {
      do {
        dirty = false;
        const { deferred, restart } = await host.run();
        if (restart) {
          report("history-restart-required");
          return stop();
        }
        if (deferred) report("receipt-deferred");
      } while (dirty && !lifetime.aborted);
    })()
      .catch(stop)
      .finally(() => {
        draining = undefined;
      });
  }
  function check() {
    try {
      policy.authorize({ ...policy.pins, source: "chat" });
      const delay = policy.pins.expires - Date.now();
      clearTimeout(timer);
      timer = setTimeout(check, Math.min(2147483647, Math.max(1, delay)));
    } catch {
      stop();
    }
  }
  try {
    socket.once("close", stop);
    pinWatch = watch(home, (_, name) => {
      if (!name || name === "pins.json") check();
    });
    pinWatch.on("error", stop);
    check();
    if (socket.destroyed || lifetime.aborted) throw Error("Cancelled");
    const { actor, peer, room, initialCursor, hostKey } = policy.pins;
    host = await irisInbox({
      actor,
      peer,
      room,
      initialCursor,
      hostKey,
      directory,
      privateKey: key,
      irisPhone: async (args) => (phone = await phoneFactory(args)),
      confirmInPrivatePaseo: (link, sig) =>
        confirmInPrivatePaseo(socket, link, sig),
      authorize: policy.authorize,
      record: policy.record,
      onEnded: stop,
      signal: lifetime,
    });
    if (lifetime.aborted || socket.destroyed) throw Error("Cancelled");
    watcher = watch(directory, (_, name) => {
      if (!name || name.endsWith(".json")) run();
    });
    watcher.on("error", stop);
    socket.off("close", stop);
    socket.end("connected\n");
    report("connected");
    run();
    if (!lifetime.aborted)
      await new Promise((resolve) =>
        lifetime.addEventListener("abort", resolve, { once: true }),
      );
  } finally {
    stop();
    clearTimeout(timer);
    try {
      watcher?.close();
      pinWatch?.close();
      await draining;
      await host?.close();
    } finally {
      try {
        policy.close();
      } finally {
        if (phone)
          report(
            (await phone.close())
              ? "revoke-request-accepted"
              : "check-revocation",
          );
      }
    }
  }
}
