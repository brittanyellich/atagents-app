// An MCP agent connecting to the app the way a real client does: dynamic
// registration, PKCE, the app's connect page (signing in as the agent's own
// account), then tool calls over Streamable HTTP with the bearer token.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const REDIRECT = "http://127.0.0.1:5555/callback";

// `approve(url)` completes the PDS's consent for the agent's account and
// resolves to the app's /oauth/callback URL it redirects to.
export async function connectAgent(origin, handle, approve) {
  const go = (path, init = {}) =>
    fetch(new URL(path, origin), { redirect: "manual", ...init });
  const registered = await go("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "test agent",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();
  const verifier = randomBytes(32).toString("base64url");
  const authorize = await go(
    "/authorize?" +
      new URLSearchParams({
        client_id,
        response_type: "code",
        redirect_uri: REDIRECT,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: "agent",
        scope: "chat",
        resource: new URL("/mcp", origin).href,
      }),
  );
  assert.equal(authorize.status, 303);
  const cookie = authorize.headers.getSetCookie()[0].split(";")[0];
  const transaction = new URL(
    authorize.headers.get("location"),
    origin,
  ).searchParams.get("transaction");
  const consent = await go("/oauth/connect?transaction=" + transaction, {
    headers: { cookie },
  });
  const csrf = (await consent.text()).match(/name="csrf" value="([\w-]+)"/)[1];
  const connect = await go("/oauth/connect", {
    method: "POST",
    headers: { cookie, origin },
    body: new URLSearchParams({ transaction, csrf, actor: handle }),
  });
  assert.equal(connect.status, 303, await connect.text());
  const callback = await approve(new URL(connect.headers.get("location")));
  const back = await go(callback.pathname + callback.search, {
    headers: { cookie },
  });
  assert.equal(back.status, 303);
  const code = new URL(back.headers.get("location")).searchParams.get("code");
  const token = await go("/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource: new URL("/mcp", origin).href,
    }),
  });
  assert.equal(token.status, 200);
  const { access_token } = await token.json();
  const client = new Client({ name: "test agent", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", origin), {
      requestInit: { headers: { authorization: "Bearer " + access_token } },
    }),
  );
  const call = async (name, args = {}) =>
    (await client.callTool({ name, arguments: args })).structuredContent;
  // A raw MCP request with the same bearer token, outside the SDK client.
  const raw = (body) =>
    fetch(new URL("/mcp", origin), {
      method: "POST",
      headers: {
        authorization: "Bearer " + access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
  return {
    call,
    raw,
    getToken: async () => access_token,
    close: () => client.close(),
  };
}
