// For shutdown.test.js: the real sign-in client, stores and event streams in
// a process of its own. Only the account server is made up. It says when it is
// asked with a token or code, and when what it handed out has been saved.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import express from "express";
import { createEvents, streamEvents } from "../../src/events.js";
import { createAtproto, sealedStore } from "../../src/oauth.js";
import { connectionName } from "../../src/participant-binding.js";
import { PARTICIPANT, SIGN_IN, SPACE_TYPE } from "../../src/scopes.js";
import { drain } from "../../src/shutdown.js";
import { expiringStore, nonce } from "../../src/store.js";

const did = "did:plc:" + "a".repeat(24);
const pds = "https://pds.test";
const say = (line) => console.log(line);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tokens = (refresh_token) => ({
  access_token: nonce(),
  refresh_token,
  token_type: "DPoP",
  scope: PARTICIPANT,
  sub: did,
});
const grant = () => ({
  dpopJwk: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export(
    { format: "jwk" },
  ),
  authMethod: { method: "none" },
});

const service = {
  id: "#atproto_pds",
  type: "AtprotoPersonalDataServer",
  serviceEndpoint: pds,
};
const answers = {
  "/xrpc/com.atproto.identity.resolveIdentity": () => ({
    did,
    didDoc: { id: did, service: [service] },
  }),
  "/.well-known/oauth-protected-resource": () => ({
    resource: pds,
    authorization_servers: [pds],
  }),
  "/.well-known/oauth-authorization-server": () => ({
    issuer: pds,
    authorization_endpoint: pds + "/authorize",
    token_endpoint: pds + "/token",
    pushed_authorization_request_endpoint: pds + "/par",
    require_pushed_authorization_requests: true,
    client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ["none"],
    dpop_signing_alg_values_supported: ["ES256"],
  }),
  "/token": async (body) => {
    const spent = body.get("refresh_token") ?? body.get("code");
    say("asked " + spent);
    if (spent === "stuck") await new Promise(() => {});
    await wait(400);
    if (spent !== "bad")
      return { ...tokens("after-" + spent), expires_in: 3600 };
  },
};
globalThis.fetch = async (input, init) => {
  const sent = new Request(input, init);
  const answer = answers[new URL(sent.url).pathname];
  if (!answer) return new Response(null, { status: 404 });
  const body = await answer(new URLSearchParams(await sent.text()));
  return body
    ? Response.json(body)
    : Response.json({ error: "invalid_grant" }, { status: 400 });
};

const sessionKey = randomBytes(32);
const raw = expiringStore(60_000);
const sealed = sealedStore(raw, sessionKey);
const slowly =
  (write) =>
  async (name, ...values) => {
    await wait(200);
    const result = write(name, ...values);
    const token = (await sealed.get(name))?.tokenSet?.refresh_token;
    if (token) say("saved " + token);
    return result;
  };
const states = expiringStore(60_000);
const stores = {
  "pds-state": states,
  "pds-sessions": {
    ...raw,
    set: slowly(raw.set),
    compare: slowly(raw.compare),
  },
};
const atproto = createAtproto("http://127.0.0.1", {
  localPds: pds,
  sessionKey,
  store: (name) => stores[name],
});

// Expired sessions, so the next use has to refresh them.
const expired = (name, token) =>
  sealed.set(name, {
    ...grant(),
    tokenSet: {
      ...tokens(token),
      iss: pds,
      aud: pds,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    },
  });
await expired(`participant|${SPACE_TYPE}|${did}`, "participant");
await expired("bad|" + did, "bad");
await expired("stuck|" + did, "stuck");
const binding = { id: "iris:" + nonce(), agent: did, issuer: pds };
await expired(connectionName(binding.id, did), "bound");
binding.oauth = await atproto.participantCommitment(binding);
states.set("s", {
  ...grant(),
  iss: pds,
  verifier: nonce(),
  appState: JSON.stringify({ purpose: "signin", scope: SIGN_IN }),
});

const participant = () => atproto.restore("participant", did);
const events = createEvents({
  rooms: {
    async history() {
      await participant();
      return { messages: [], resumeCursor: "c", complete: true };
    },
  },
  origin: "http://x.test",
  secret: "s",
});
const app = express();
const on = (path, work) =>
  app.get(path, async (req, res) => {
    try {
      await work(req);
      res.send("ok");
    } catch {
      say("failed " + req.params.purpose);
      res.sendStatus(500);
    }
  });
on("/use/:purpose", (req) => atproto.restore(req.params.purpose, did));
on("/twice", async () => {
  const session = await participant();
  await session.getTokenInfo(true);
});
on("/bound", () => atproto.restoreBound(binding));
on("/callback", () =>
  atproto.callback(
    new URLSearchParams({ state: "s", code: "code" }),
    async () => true,
  ),
);
app.get("/stream", (req, res) =>
  streamEvents(events, req, res, {
    actor: did,
    connection: "c",
    authorized: async () => true,
  }),
);
const server = app.listen(0, "127.0.0.1", () => say(server.address().port));
process.on("SIGTERM", drain(server, events, atproto));
