// Trusted process only. No key paths, credentials, room names or endpoints
// are read from messages. The operator binds the adapter from Chat #42.
import { createPublicKey } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { inboxHost } from "./inbox-host.mjs";
import { listen } from "./room-notifications.mjs";

const origin = "https://atagents.chat";
export async function irisInbox({
  actor,
  peer,
  room,
  directory,
  initialCursor,
  privateKey,
  hostKey,
  irisPhone,
  confirmInPrivatePaseo,
  authorize,
  record,
  onEnded,
  signal,
}) {
  if (
    privateKey?.type !== "private" ||
    privateKey.asymmetricKeyType !== "ed25519" ||
    createPublicKey(privateKey)
      .export({ format: "der", type: "spki" })
      .toString("base64url") !== hostKey ||
    [irisPhone, confirmInPrivatePaseo, authorize, record, onEnded].some(
      (fn) => typeof fn !== "function",
    ) ||
    !signal ||
    signal.aborted
  )
    throw Error("Invalid trusted host binding");
  const stop = new AbortController();
  const client = new Client({ name: "iris-inbox", version: "1" });
  let host, phone, stream, draining, closing;
  const binding = Object.freeze({ actor, peer, room, source: "chat" });
  async function allowed(ref = binding) {
    // A shutdown or unknown policy must defer a receipt, never mark it denied.
    stop.signal.throwIfAborted();
    const result = await authorize(ref);
    stop.signal.throwIfAborted();
    if (typeof result !== "boolean") throw Error("Policy unavailable");
    return result;
  }
  function close() {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      signal.removeEventListener("abort", abort);
      await Promise.allSettled([client.close(), stream, draining]);
      host?.close();
      phone = undefined;
    });
    stop.abort();
    return closing;
  }
  function abort() {
    void close();
  }
  function lost() {
    if (stop.signal.aborted) return;
    abort();
    Promise.resolve()
      .then(() => onEnded())
      .catch(() => {});
  }
  signal.addEventListener("abort", abort, { once: true });
  const refuse = () => {
    throw Error("Iris Chat unavailable");
  };
  async function sessionFetch(url, init) {
    const target = new URL(url);
    if (target.origin !== origin || !(await allowed())) return refuse();
    if (target.pathname === "/mcp/events") {
      if (
        target.searchParams.get("room") !== room ||
        target.searchParams.get("hints") !== "1"
      )
        return refuse();
    } else if (target.pathname !== "/mcp") return refuse();
    const response = await phone.fetch(target, {
      ...init,
      signal: AbortSignal.any([
        stop.signal,
        ...(init?.signal ? [init.signal] : []),
      ]),
    });
    if (response.status === 401 || response.status === 403) lost();
    return response;
  }
  async function call(name, args) {
    if (
      !["history", "start"].includes(name) ||
      args.room !== room ||
      !(await allowed())
    )
      return refuse();
    const result = await client.callTool({ name, arguments: args });
    // The one refusal the host must tell apart: retrying can't fix it.
    const restart =
      result.structuredContent?.code === "history_restart_required";
    if ((result.isError && !restart) || !(await allowed())) return refuse();
    return result.structuredContent;
  }
  try {
    host = inboxHost({
      actor,
      peer,
      room,
      directory,
      initialCursor,
      authorize: allowed,
      getSession: (did) => (did === actor ? { did: actor, call } : refuse()),
      record: async (ref) =>
        (await allowed(ref)) && (await record(ref)) === true,
    });
    if (!(await allowed())) return refuse();
    phone = await irisPhone({ did: actor, privateKey, onEnded: lost });
    if (
      !/^https:\/\/atagents\.chat\/oauth\/iris#[\w-]{43}$/.test(phone.link) ||
      !(await allowed())
    )
      return refuse();
    const approval = AbortSignal.any([
      stop.signal,
      AbortSignal.timeout(300000),
    ]);
    const cancelled = new Promise((_, reject) => {
      approval.addEventListener("abort", () => reject(Error()), { once: true });
    });
    if (
      (await Promise.race([
        confirmInPrivatePaseo(phone.link, approval),
        cancelled,
      ])) !== true ||
      !(await allowed())
    )
      return refuse();
    approval.throwIfAborted();
    await phone.collect();
    if (!(await allowed())) return refuse();
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", origin), {
        fetch: sessionFetch,
      }),
    );
    const ready = Promise.withResolvers();
    stream = listen({
      room,
      box: host.box,
      sessionFetch,
      signal: stop.signal,
      onReady: ready.resolve,
    });
    stream.then(lost, lost);
    await Promise.race([
      ready.promise,
      stream.then(refuse),
      new Promise((_, reject) => {
        const timeout = AbortSignal.any([
          stop.signal,
          AbortSignal.timeout(30000),
        ]);
        if (timeout.aborted) reject(Error());
        else
          timeout.addEventListener("abort", () => reject(Error()), {
            once: true,
          });
      }),
    ]);
    if (!(await allowed())) return refuse();
    return Object.freeze({
      run() {
        if (stop.signal.aborted) return refuse();
        return (draining ??= host.run().finally(() => {
          draining = undefined;
        }));
      },
      close,
    });
  } catch {
    await close();
    return refuse();
  }
}
