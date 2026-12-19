// Imported only by Iris's trusted host. Never serialize the host key, verifier,
// token response or a pending request into model-visible state.
import { createHash, randomBytes, sign } from "node:crypto";
const origin = "https://atagents.chat";
export async function irisPhone({ did, privateKey, send = fetch, onEnded }) {
  const post = async (path, data) => {
    const r = await send(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) throw Error("Iris sign-in unavailable");
    return r.json();
  };
  const { challenge } = await post("/oauth/iris/challenge", {});
  const verifier = randomBytes(32).toString("base64url");
  const proof = createHash("sha256").update(verifier).digest("base64url");
  const signature = sign(
    null,
    Buffer.from(
      JSON.stringify(["iris-chat-v1", origin, did, challenge, proof]),
    ),
    privateKey,
  ).toString("base64url");
  const { id } = await post("/oauth/iris/request", {
    challenge,
    proof,
    signature,
  });
  if (typeof id !== "string" || !/^[-\w]{43}$/.test(id))
    throw Error("Invalid approval");
  let tokens,
    expires,
    rotating,
    closing = false,
    ended = false;
  function end() {
    if (!ended) {
      ended = true;
      tokens = undefined;
      onEnded?.();
    }
  }
  function save(next) {
    if (
      ended ||
      !next.access_token ||
      !next.refresh_token ||
      next.scope !== "chat" ||
      !(next.expires_in > 0)
    )
      throw Error("Iris connection ended");
    tokens = next;
    expires = Date.now() + tokens.expires_in * 1000 - 30000;
  }
  async function renew() {
    try {
      const response = await send(origin + "/token", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        body: new URLSearchParams({
          client_id: "iris:" + id,
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }),
      });
      if (!response.ok) throw Error();
      save(await response.json());
    } catch {
      end();
      throw Error("Iris connection ended");
    }
  }
  return {
    link: origin + "/oauth/iris#" + id,
    async collect() {
      if (ended || closing || tokens) throw Error("Request unavailable");
      save(await post("/oauth/iris/collect", { id, verifier }));
    },
    // Explicit shutdown of this one Chat family. Upstream PDS consent
    // remains a separate account-page control.
    async close() {
      if (ended || closing) return false;
      closing = true;
      await rotating?.catch(() => {});
      ended = true;
      const token = tokens?.refresh_token;
      tokens = undefined;
      if (!token) return false;
      try {
        const response = await send(origin + "/revoke", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(6000),
          body: new URLSearchParams({
            client_id: "iris:" + id,
            token,
            token_type_hint: "refresh_token",
          }),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    async fetch(url, init = {}) {
      const dest = new URL(url);
      if (
        dest.origin !== origin ||
        dest.username ||
        dest.password ||
        !["/mcp", "/mcp/events"].includes(dest.pathname) ||
        ended ||
        closing ||
        !tokens
      )
        throw Error("Iris connection unavailable");
      if (Date.now() >= expires)
        await (rotating ??= renew().finally(() => {
          rotating = undefined;
        }));
      if (ended || closing) throw Error("Iris connection unavailable");
      const headers = new Headers(init.headers);
      headers.set("Authorization", "Bearer " + tokens.access_token);
      const r = await send(dest, { ...init, headers, redirect: "error" });
      if (r.status === 401 || r.status === 403) end();
      return r;
    },
  };
}
