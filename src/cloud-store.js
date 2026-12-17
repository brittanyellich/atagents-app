import { createHash } from "node:crypto";
import { assertTtl } from "./store.js";

// Durable state through the Worker's OAuthState Durable Object.
export function cloudStore(namespace, ttl, fetcher = fetch) {
  assertTtl(ttl);
  async function request(method, key, body) {
    if (typeof key !== "string") return;
    const hash = createHash("sha256").update(key).digest("hex");
    const unavailable = () => new Error("Session storage unavailable.");
    const response = await fetcher(
      "http://atagents-state.internal/" + namespace + "/" + hash,
      {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        ...(body && {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }),
      },
    ).catch(() => {
      throw unavailable();
    });
    // A write counts only once the gateway says it stored it (204).
    if (method === "PUT") {
      if (response.status !== 204) throw unavailable();
      return;
    }
    // Deleting something already gone is fine; reads of a missing key are
    // undefined.
    if (response.status === 404 || response.status === 204) return;
    if (!response.ok) throw unavailable();
    return response.json();
  }
  return {
    get: (key) => request("GET", key),
    set: (key, value) =>
      request("PUT", key, { value, expires: Date.now() + ttl }),
    del: (key) => request("DELETE", key),
    raise: (key, value) =>
      request("PATCH", key, { value, expires: Date.now() + ttl }),
    take: (key) => request("POST", key),
  };
}
