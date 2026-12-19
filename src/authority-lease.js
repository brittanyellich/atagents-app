// Private Chat boundary. A signed allow is valid only for this challenge
// and the exact RP epoch pinned at approval. Never serialize lease state.
import { createHash, verify } from "node:crypto";
import { nonce } from "./store.js";

const limit = 60000;
const hash = (value) => createHash("sha256").update(value).digest("base64url");
function requireLease(ok) {
  if (!ok) throw Error("Chat authority unavailable");
}

export function validateRpKey(pins) {
  const publicKey = pins.rpKey;
  requireLease(
    publicKey?.type === "public" &&
      publicKey.asymmetricKeyType === "ed25519" &&
      !publicKey.equals(pins.publicKey) &&
      hash(publicKey.export({ type: "spki", format: "der" })) !==
        pins.receiptPin,
  );
  return publicKey;
}

export async function participant({
  authority,
  binding,
  digest,
  session,
  epoch,
  pins,
  dispatch,
}) {
  const { attest } = authority ?? {};
  const publicKey = validateRpKey(pins);
  requireLease(
    typeof epoch === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(epoch) &&
      Buffer.from(epoch, "base64url").toString("base64url") === epoch &&
      typeof dispatch === "function" &&
      typeof attest === "function",
  );
  let active,
    pending,
    closed = false;
  const live = (lease) =>
    !closed &&
    lease &&
    !lease.signal.aborted &&
    Date.now() >= lease.wall &&
    Date.now() < lease.wall + limit &&
    performance.now() < lease.tick + limit;

  async function renew() {
    const wall = Date.now(),
      tick = performance.now();
    const challenge = JSON.stringify([
      "chat-authority-allow/v1",
      binding,
      digest,
      hash(session),
      epoch,
      nonce(),
    ]);
    const timeout = AbortSignal.timeout(5000);
    const signature = await Promise.race([
      attest(challenge, timeout),
      new Promise((_, reject) =>
        timeout.addEventListener(
          "abort",
          () => reject(Error("Authority timeout")),
          { once: true },
        ),
      ),
    ]);
    requireLease(
      typeof signature === "string" &&
        /^[\w-]{86}$/.test(signature) &&
        verify(
          null,
          Buffer.from(challenge),
          publicKey,
          Buffer.from(signature, "base64url"),
        ),
    );
    const controller = new AbortController();
    const lease = {
      wall,
      tick,
      signal: controller.signal,
      abort: () => controller.abort(),
    };
    requireLease(live(lease));
    const remaining = Math.floor(
      limit - Math.max(Date.now() - wall, performance.now() - tick),
    );
    requireLease(remaining > 0);
    const timer = setTimeout(lease.abort, remaining);
    timer.unref?.();
    lease.signal.addEventListener("abort", () => clearTimeout(timer), {
      once: true,
    });
    active = lease;
    return lease;
  }
  function close() {
    closed = true;
    active?.abort();
  }
  async function acquire() {
    requireLease(!closed);
    if (live(active)) return active;
    active?.abort();
    pending ??= renew()
      .catch((error) => {
        close();
        throw error;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }
  await acquire();
  return Object.freeze({
    close,
    async invoke(action, input) {
      requireLease(["list_rooms", "start", "history", "send"].includes(action));
      const lease = await acquire();
      const check = () => requireLease(live(lease));
      check();
      const result = await dispatch({
        action,
        input,
        session,
        signal: lease.signal,
        check,
      });
      check();
      return result;
    },
  });
}
