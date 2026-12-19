import { createHash, verify, randomBytes } from "node:crypto";
import express from "express";
import { nonce, expiringStore } from "./store.js";
import { PARTICIPANT, missingScopes } from "./scopes.js";

const valid = (x) => typeof x === "string" && /^[\w-]{43}$/.test(x);
const hash = (x) => createHash("sha256").update(x).digest("base64url");
const denied = (res) =>
  res
    .status(403)
    .send("Request unavailable. Start again in your private Terminal.");
export const irisId = (id) => typeof id === "string" && id.startsWith("iris:");

// A separate PDS session for every approval. Never fall back to the browser
// participant grant or allow a fresh login to restore an old connection.
export async function liveIris(config, atproto, id, did) {
  if (!config || did !== config.did || !irisId(id)) throw Error("Unavailable");
  const session = await atproto.restore(id, did);
  const info = await session.getTokenInfo();
  if (
    !info.scope ||
    missingScopes(info.scope, PARTICIPANT, did).length ||
    missingScopes(PARTICIPANT, info.scope, did).length ||
    info.sub !== did ||
    info.iss !== config.pds ||
    ![config.pds, config.pds + "/"].includes(info.aud) ||
    info.expired
  )
    throw Error("Unavailable");
  const r = await session.fetchHandler("/xrpc/com.atproto.server.getSession", {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok || (await r.json()).did !== did) throw Error("Unavailable");
  return session;
}

export function irisRoutes(
  app,
  { origin, config, atproto, store, pending, clients, connect },
) {
  const { did, pds, publicKey } = config;
  if (
    !/^did:plc:[a-z2-7]{24}$/.test(did) ||
    publicKey.asymmetricKeyType !== "ed25519"
  )
    throw Error("Invalid Iris configuration");
  const challenges = expiringStore(60000, 128);
  const tickets = store("pending", 300000);
  const path = "/oauth/iris";
  const guard = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch {
      denied(res);
    }
  };
  app.use(path, (_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    });
    next();
  });
  const json = express.json({ limit: "2kb" });
  app.post(
    path + "/challenge",
    guard(async (req, res) => {
      const challenge = nonce();
      challenges.set(challenge, true);
      res.json({ challenge });
    }),
  );
  app.post(
    path + "/request",
    json,
    guard(async (req, res) => {
      const { challenge, proof, signature } = req.body;
      if (
        !valid(challenge) ||
        !valid(proof) ||
        typeof signature !== "string" ||
        !verify(
          null,
          Buffer.from(
            JSON.stringify(["iris-chat-v1", origin, did, challenge, proof]),
          ),
          publicKey,
          Buffer.from(signature, "base64url"),
        ) ||
        !challenges.take(challenge)
      )
        return denied(res);
      const id = nonce();
      await tickets.set("link:" + id, {
        proof,
        until: Date.now() + 300000,
        did,
      });
      res.json({ id });
    }),
  );
  app.get(path, (_req, res) => {
    // Keep Origin on the same-site confirmation POST. The redirect switches to no-referrer.
    res.set("Referrer-Policy", "same-origin");
    const csp = randomBytes(18).toString("base64");
    res.set(
      "Content-Security-Policy",
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-" +
        csp +
        "'; form-action 'self' " +
        pds,
    );
    res
      .type("html")
      .send(
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Reconnect Iris</title><h1>Reconnect Iris to Chat</h1><p>Only continue if you just scanned the QR code in your own Terminal. Press Enter there only after this phone shows “Iris approved”. Sign in as Iris on ${pds}. This lets Iris read and send messages in existing rooms. No owner or invitation access.</p><p>${did}</p><form method="post" action="/oauth/iris/open"><input type="hidden" name="id"><button disabled>Continue to Iris’s PDS</button></form><script nonce="${csp}">const id=location.hash.slice(1);history.replaceState(null,"",location.pathname);if(/^[a-zA-Z0-9_-]{43}$/.test(id)){document.querySelector("input").value=id;document.querySelector("button").disabled=false}</script>`,
      );
  });
  app.post(
    path + "/open",
    express.urlencoded({ extended: false, limit: "1kb" }),
    guard(async (req, res) => {
      const id = req.body.id;
      if (req.get("Origin") !== origin || !valid(id)) return denied(res);
      const link = await tickets.take("link:" + id);
      if (link?.did !== did || link.until <= Date.now()) return denied(res);
      const clientId = "iris:" + id;
      const transaction = nonce(),
        browser = nonce();
      await pending.set(transaction, { ...link, browser, clientId });
      const url = await atproto.authorize(did, {
        purpose: clientId,
        scope: PARTICIPANT,
        state: "mcp:" + transaction,
      });
      if (
        url.origin !== pds ||
        url.pathname !== "/oauth/authorize" ||
        url.username ||
        url.password ||
        url.hash
      )
        return denied(res);
      res.cookie("mcp_connect", browser, {
        httpOnly: true,
        sameSite: "lax",
        secure: origin.startsWith("https:"),
        path: "/oauth",
        maxAge: 300000,
      });
      res.redirect(303, url.href);
    }),
  );
  app.post(
    path + "/collect",
    json,
    guard(async (req, res) => {
      const { id, verifier } = req.body;
      if (!valid(id) || !valid(verifier)) return denied(res);
      const key = "approved:" + id + ":" + hash(verifier);
      const grant = await tickets.get(key);
      if (!grant) return res.sendStatus(404);
      if (grant.did !== did || grant.until <= Date.now()) return denied(res);
      await liveIris(config, atproto, grant.clientId, did);
      await clients.set(grant.clientId, {
        client_id: grant.clientId,
        client_name: "Iris · private Terminal",
        redirect_uris: [],
        grant_types: ["refresh_token"],
        token_endpoint_auth_method: "none",
      });
      // Do the fallible PDS check before the atomic claim. Exactly one
      // collector can issue credentials. Never retry after publishing them.
      const claim = await tickets.take(key);
      if (!claim || claim.until <= Date.now()) return denied(res);
      let tokens;
      try {
        tokens = await connect(claim);
      } catch {
        // No response was exposed. Preserve the original approval deadline.
        if (claim.until > Date.now()) await tickets.set(key, claim);
        return res.sendStatus(503);
      }
      res.json(tokens);
    }),
  );
  return async (res, result, grant) => {
    if (
      grant.did !== did ||
      grant.until <= Date.now() ||
      result.did !== did ||
      result.purpose !== grant.clientId
    )
      return denied(res);
    await tickets.set(
      "approved:" + grant.clientId.slice(5) + ":" + grant.proof,
      { did, clientId: grant.clientId, until: grant.until },
    );
    res
      .set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
      .type("text")
      .send(
        "Iris approved. Press Enter in the same Terminal window to finish.",
      );
  };
}
