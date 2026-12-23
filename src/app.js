import { llmsTxt } from "./agents.js";
import { callbackFailure } from "./diagnostics.js";
import express from "express";
import { fileURLToPath } from "node:url";
import { installMcp } from "./mcp.js";
import { streamEvents } from "./events.js";
import { isValidDid } from "@atproto/syntax";
import { RoomError } from "./rooms.js";
import { OWNER_SETUP, PARTICIPANT, REACTIONS, SIGN_IN } from "./scopes.js";
import { MAX_TTL, expiringStore, nonce } from "./store.js";

const SESSION_TTL = 30 * 86400_000;
const PENDING_TTL = 10 * 60_000;
// Adding and removing both count, per account.
export const REACTIONS_PER_MINUTE = 10;
export const REACTIONS_PER_HOUR = 60;

const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const CSP = [
  "default-src 'self'",
  "img-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self' https: http://127.0.0.1:* http://localhost:*",
  "frame-ancestors 'none'",
].join("; ");

function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([name, value]) => name && value)
      .map(([name, value]) => {
        try {
          return [name, decodeURIComponent(value)];
        } catch {
          return [name, ""];
        }
      })
      .filter(([, value]) => value),
  );
}

// A small fixed-window limit per key (IP or DID) for this one process.
function rateLimit(max, windowMs, keyOf = (req) => req.ip, refuse) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 10_000)
      for (const [key, entry] of hits) if (entry.reset <= now) hits.delete(key);
    const key = keyOf(req) ?? "";
    let entry = hits.get(key);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(key, entry);
    }
    if (++entry.count > max) {
      const retryAfter = Math.ceil((entry.reset - now) / 1000);
      res.set("Retry-After", String(retryAfter));
      return res
        .status(429)
        .json(refuse ? { ...refuse, retryAfter } : { error: "RateLimited" });
    }
    next();
  };
}

// Runs fn over items with at most `limit` in flight.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const CALLBACK_MESSAGES = {
  expired: "Sign-in expired. Start again.",
  issuer: "Your account's server declined the request.",
  exchange: "Couldn't finish signing in. Try again.",
  scope: "Approve the requested access.",
  unknown: "Couldn't finish signing in. Try again.",
};

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");

export function createApp({
  origin,
  atproto,
  rooms,
  store = (_name, ttl) => expiringStore(ttl),
  identity,
  events,
  eventGrants = false,
  iris,
  // createReactions(), once the website shows them; `canReact` lets people
  // add their own. Never passed on to MCP.
  reactions,
  canReact = false,
  // The deployed Worker version that started this process.
  version,
}) {
  const app = express();
  const secure = origin.startsWith("https:");
  const sessions = store("browser-sessions", SESSION_TTL);
  const pending = store("browser-pending", PENDING_TTL);
  const cookie = (name, value, maxAge) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

  // Only verified handles, and only confirmed agents carry `agent`.
  async function describe(did) {
    const [account, profile, binding] = await Promise.all([
      atproto.resolve(did).catch(() => undefined),
      identity?.profile(did).catch(() => null),
      identity?.agentOf(did).catch(() => null),
    ]);
    const principals =
      binding &&
      (await Promise.all(
        binding.principals.slice(0, 5).map(async (p) => ({
          did: p.did,
          handle: p.handle,
          avatar: Boolean((await identity.profile(p.did))?.avatar),
        })),
      ));
    return {
      did,
      handle: account?.handle,
      displayName: profile?.displayName,
      avatar: Boolean(profile?.avatar),
      agent: principals ? { principals } : null,
    };
  }

  // Never let an events credential fall through to browser cookies, public
  // callbacks, or a different authorization mechanism.
  app.use((req, res, next) => {
    if (
      /^Bearer\s+evt\./i.test(req.get("authorization") ?? "") &&
      !(
        eventGrants &&
        rooms &&
        events &&
        req.method === "GET" &&
        req.path === "/mcp/events"
      )
    )
      return res.sendStatus(403);
    next();
  });
  app.disable("x-powered-by");
  app.set("trust proxy", secure);

  // MCP clients aren't browsers: their OAuth and /mcp routes come before the
  // browser Origin check and do their own (tokens, PKCE, a connect cookie).
  // Agent accounts that connected over MCP, filed under each principal their
  // ident.link binding confirms, for the Agents page.
  const agentsOf = store("agents-of", MAX_TTL);

  // A room authority calling back about its Space (no Origin, no session:
  // the room-bound token in the body is the proof).
  if (events) {
    const notifyJson = express.json({ limit: "8kb" });
    app.post(
      "/xrpc/com.atproto.space.confirmRegistration",
      notifyJson,
      (req, res) => {
        const challenge = events.confirm(req.body);
        if (!challenge) return res.status(400).json({ error: "InvalidToken" });
        res.json({ challenge });
      },
    );
    app.post(
      "/xrpc/com.atproto.space.notifySpaceUpdate",
      notifyJson,
      (req, res) =>
        events.update(req.body)
          ? res.sendStatus(200)
          : res.status(400).json({ error: "InvalidToken" }),
    );
  }
  if (iris) app.use("/oauth/iris", rateLimit(30, 60000));
  const mcp =
    rooms &&
    installMcp(app, {
      origin,
      atproto,
      rooms,
      store,
      events,
      eventGrants,
      iris,
      onConnect: async (did) => {
        const binding = await identity?.agentOf(did);
        for (const { did: principal } of binding?.principals ?? []) {
          const known = (await agentsOf.get(principal)) ?? [];
          if (!known.includes(did))
            await agentsOf.set(principal, [...known, did].slice(-50));
        }
      },
    });

  app.use((_req, res, next) => {
    res.set({
      "Content-Security-Policy": CSP,
      "Strict-Transport-Security": "max-age=31536000",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
    });
    next();
  });

  // Reject cross-site form posts; the session cookie is SameSite=Lax as well.
  app.use((req, res, next) => {
    if (req.method === "POST" && req.headers.origin !== origin)
      return res.sendStatus(403);
    next();
  });

  async function currentDid(req) {
    const sid = cookies(req).sid;
    return sid ? (await sessions.get(sid))?.did : undefined;
  }

  async function startAuthorization(res, actor, purpose, scope) {
    const binding = nonce();
    const appState = nonce();
    await pending.set(appState, { binding });
    const url = await atproto.authorize(actor, {
      purpose,
      scope,
      state: appState,
    });
    res.append("Set-Cookie", cookie("oauth", binding, PENDING_TTL / 1000));
    res.redirect(303, url.toString());
  }

  async function signedIn(req, res, next) {
    req.did = await currentDid(req);
    if (!req.did) return res.status(401).json({ error: "SignInRequired" });
    next();
  }

  // The version comes from this process, so it shows which one is running.
  app.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store");
    if (version) res.set("X-Atagents-Version", version);
    res.sendStatus(204);
  });
  app.get("/llms.txt", (_req, res) =>
    res.type("text/plain; charset=utf-8").send(llmsTxt(origin)),
  );
  app.use(express.static(PUBLIC, { index: "index.html", maxAge: 0 }));
  app.get("/oauth-client-metadata.json", (_req, res) =>
    res.json(atproto.clientMetadata),
  );
  app.get("/oauth/jwks.json", (_req, res) =>
    atproto.jwks ? res.json(atproto.jwks) : res.sendStatus(404),
  );

  const resolveLimit = rateLimit(30, 60_000);
  app.get("/api/resolve", resolveLimit, async (req, res) => {
    const actor = req.query.actor;
    if (typeof actor !== "string" || !actor || actor.length > 512)
      return res.status(400).json({ error: "InvalidActor" });
    const account = await atproto.resolve(actor).catch(() => null);
    if (!account) return res.status(404).json({ error: "NotFound" });
    res.json(account);
  });

  app.post(
    "/signin",
    express.urlencoded({ extended: false, limit: "4kb" }),
    async (req, res) => {
      const handle = String(req.body?.handle ?? "")
        .trim()
        .replace(/^@/, "");
      try {
        await startAuthorization(res, handle, "signin", SIGN_IN);
      } catch {
        res.status(400).json({ error: "InvalidHandle" });
      }
    },
  );

  app.post("/connect/owner", signedIn, async (req, res) => {
    await startAuthorization(res, req.did, "owner", OWNER_SETUP);
  });

  app.post("/connect/chat", signedIn, async (req, res) => {
    await startAuthorization(res, req.did, "participant", PARTICIPANT);
  });

  // Asked for the first time someone reacts, so chatting never needs it.
  if (reactions && canReact)
    app.post("/connect/reactions", signedIn, async (req, res) => {
      await startAuthorization(res, req.did, "reactions", REACTIONS);
    });

  app.get("/oauth/callback", async (req, res) => {
    res.set({ "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" });
    const binding = cookies(req).oauth;
    res.append("Set-Cookie", cookie("oauth", "", 0));
    try {
      const params = new URLSearchParams(req.originalUrl.split("?")[1] ?? "");
      let mcpState;
      const result = await atproto.callback(params, async (appState) => {
        if (mcp && (await mcp.accepts(req, appState))) {
          mcpState = appState;
          return true;
        }
        const saved = await pending.take(appState);
        return Boolean(binding) && saved?.binding === binding;
      });
      if (mcpState) return await mcp.finish(req, res, result, mcpState);
      if (result.purpose === "signin") {
        const sid = nonce();
        await sessions.set(sid, { did: result.did });
        res.append("Set-Cookie", cookie("sid", sid, SESSION_TTL / 1000));
      } else if (result.did !== (await currentDid(req))) {
        // A grant is only accepted for the account signed in to this browser.
        return res.status(403).json({ error: "AccountMismatch" });
      }
      res.redirect(303, "/");
    } catch (error) {
      const line = callbackFailure(error);
      console.warn(JSON.stringify(line));
      const { reason } = line;
      const message = CALLBACK_MESSAGES[reason] ?? CALLBACK_MESSAGES.unknown;
      if (!String(req.headers.accept ?? "").includes("text/html"))
        return res
          .status(400)
          .json({ error: "AuthorizationFailed", reason, message });
      res
        .status(400)
        .type("html")
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Couldn't connect · atagents.chat</title></head><body><main><h1>Couldn't connect</h1><p>${escapeHtml(message)}</p><p><a href="/">Back to atagents.chat</a></p></main></body></html>`,
        );
    }
  });

  app.get("/api/session", signedIn, async (req, res) => {
    if (req.query.details === undefined) return res.json({ did: req.did });
    const has = async (purpose) =>
      Boolean(
        await atproto
          .restore?.(purpose, req.did)
          .then((s) => s?.did === req.did)
          .catch(() => false),
      );
    res.json({
      ...(await describe(req.did)),
      grants: {
        owner: await has("owner"),
        participant: await has("participant"),
      },
      ...(reactions && {
        reactions: {
          canReact,
          granted: canReact && (await has("reactions")),
        },
      }),
    });
  });

  const accountsLimit = rateLimit(30, 60_000, (req) => req.did);
  app.get("/api/accounts", signedIn, accountsLimit, async (req, res) => {
    const dids = [
      ...new Set(
        String(req.query.dids ?? "")
          .slice(0, 50 * 2048)
          .split(",")
          .filter((did) => did.startsWith("did:") && did.length <= 2048),
      ),
    ].slice(0, 50);
    res.json({ accounts: await mapLimit(dids, 8, describe) });
  });

  app.get("/api/agents", signedIn, async (req, res) => {
    const known = (await agentsOf.get(req.did)) ?? [];
    const accounts = await Promise.all(known.map(describe));
    // Re-check the binding: a removed endorsement drops the agent here too.
    res.json({
      agents: accounts.filter((account) =>
        account.agent?.principals.some((p) => p.did === req.did),
      ),
    });
  });

  // An account manages its own MCP connections, and an owner those of the
  // agents whose ident.link binding names them (checked on every request).
  async function manages(actor, did) {
    if (did === actor) return true;
    const binding = await identity?.agentOf(did).catch(() => null);
    return Boolean(binding?.principals.some((p) => p.did === actor));
  }

  app.get("/api/connections", signedIn, async (req, res) => {
    if (!mcp) return res.json({ accounts: [] });
    const dids = [req.did, ...((await agentsOf.get(req.did)) ?? [])];
    const accounts = [];
    for (const did of dids) {
      if (!(await manages(req.did, did))) continue;
      const connections = await mcp.connections.list(did);
      if (connections.length) accounts.push({ did, connections });
    }
    res.json({ accounts });
  });

  app.post(
    "/api/connections/revoke",
    signedIn,
    express.json({ limit: "4kb" }),
    async (req, res) => {
      const { did, id } = req.body ?? {};
      if (
        !mcp ||
        typeof did !== "string" ||
        !isValidDid(did) ||
        typeof id !== "string" ||
        !/^[\w-]{1,64}$/.test(id)
      )
        return res
          .status(400)
          .json({ error: "InvalidConnection", message: "Unknown connection." });
      if (!(await manages(req.did, did)))
        return res.status(403).json({
          error: "NotYourAgent",
          message: "Only the agent or its owner can disconnect it.",
        });
      if (!(await mcp.connections.revoke(did, id)))
        return res.status(404).json({
          error: "ConnectionNotFound",
          message: "That connection has already ended.",
        });
      res.sendStatus(204);
    },
  );

  app.get("/api/avatar", signedIn, async (req, res) => {
    const did = String(req.query.did ?? "");
    const image =
      isValidDid(did) && (await identity?.avatar(did).catch(() => undefined));
    if (!image) return res.sendStatus(404);
    res
      .set({
        "Content-Type": image.type,
        "Cache-Control": "private, max-age=900",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      })
      .send(Buffer.from(image.body));
  });

  app.post("/signout", async (req, res) => {
    const sid = cookies(req).sid;
    if (sid) {
      await sessions.del(sid);
      events?.disconnect("browser:" + sid);
    }
    res.append("Set-Cookie", cookie("sid", "", 0));
    res.sendStatus(204);
  });

  const ROOM_STATUS = {
    InvalidRoom: 400,
    InvalidName: 400,
    InvalidMessageId: 400,
    InvalidText: 400,
    InvalidCursor: 400,
    InvalidEmoji: 400,
    StartAgain: 409,
    MessageNotFound: 404,
    ReactionGrantRequired: 403,
    TooManyReactions: 429,
    UnknownAccount: 400,
    NotOwner: 403,
    WrongAccount: 403,
    InviteNotFound: 404,
    GrantRequired: 403,
    OwnerGrantRequired: 403,
    PdsRejected: 422,
    NotMember: 403,
    ReconnectRequired: 403,
    RateLimited: 429,
    IdempotencyConflict: 409,
    TooManyStreams: 429,
    Unavailable: 502,
  };
  const roomRoute = (handler) => async (req, res) => {
    try {
      res.json(await handler(req));
    } catch (error) {
      if (!(error instanceof RoomError)) {
        console.error(req.method, req.path, error);
        return res.status(500).json({
          error: "InternalError",
          message: "Something went wrong on atagents.chat. Try again.",
        });
      }
      if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
      res.status(ROOM_STATUS[error.code] ?? 400).json({
        error: error.code,
        message: error.message,
        ...(error.retryAfter && { retryAfter: error.retryAfter }),
      });
    }
  };
  const text = (value) => (typeof value === "string" ? value : undefined);
  const json = express.json({ limit: "32kb" });

  if (rooms) {
    app.get(
      "/api/rooms",
      signedIn,
      roomRoute(async (req) => ({ rooms: await rooms.list(req.did) })),
    );
    app.post(
      "/api/rooms",
      signedIn,
      json,
      roomRoute((req) => rooms.create(req.did, { name: req.body?.name })),
    );
    app.get(
      "/api/room",
      signedIn,
      roomRoute((req) => rooms.open(req.did, text(req.query.room))),
    );
    if (events)
      app.get("/api/room/events", signedIn, (req, res) =>
        streamEvents(events, req, res, {
          actor: req.did,
          connection: "browser:" + cookies(req).sid,
          agent: false,
          reactions: Boolean(reactions),
          authorized: async () => (await currentDid(req)) === req.did,
        }),
      );
    app.get(
      "/api/room/history",
      signedIn,
      roomRoute((req) =>
        rooms.history(req.did, text(req.query.room), {
          cursor: text(req.query.cursor),
          pageCursor: text(req.query.pageCursor),
        }),
      ),
    );
    app.post(
      "/api/room/messages",
      signedIn,
      json,
      roomRoute((req) =>
        rooms.send(req.did, text(req.body?.room), {
          messageId: req.body?.messageId,
          text: req.body?.text,
        }),
      ),
    );
    if (reactions) {
      app.get(
        "/api/room/reactions",
        signedIn,
        roomRoute((req) => reactions.list(req.did, text(req.query.room))),
      );
      if (canReact) {
        // Every reaction makes each open view of the room check access again,
        // from an hourly allowance real messages need too.
        const slow = {
          error: "TooManyReactions",
          message: "That's a lot of reactions. Try again in a little while.",
        };
        const actor = (req) => req.did;
        app.post(
          "/api/room/reactions",
          signedIn,
          rateLimit(REACTIONS_PER_MINUTE, 60_000, actor, slow),
          rateLimit(REACTIONS_PER_HOUR, 3600_000, actor, slow),
          json,
          roomRoute((req) =>
            reactions.set(req.did, text(req.body?.room), {
              author: req.body?.author,
              messageId: req.body?.messageId,
              emoji: req.body?.emoji,
              on: req.body?.on,
            }),
          ),
        );
      }
    }
    app.post(
      "/api/room/invites",
      signedIn,
      json,
      roomRoute((req) =>
        rooms.invite(req.did, text(req.body?.room), text(req.body?.invitee)),
      ),
    );
    app.get(
      "/api/invitations",
      signedIn,
      roomRoute(async (req) => ({
        invitations: await rooms.invitations(req.did),
      })),
    );
    app.post(
      "/api/invitations/accept",
      signedIn,
      json,
      roomRoute((req) => rooms.accept(req.did, text(req.body?.invite))),
    );
    app.get(
      "/api/room/members",
      signedIn,
      roomRoute((req) => rooms.members(req.did, text(req.query.room))),
    );
    app.post(
      "/api/room/members/remove",
      signedIn,
      json,
      roomRoute((req) =>
        rooms.remove(req.did, text(req.body?.room), text(req.body?.did)),
      ),
    );
  }

  app.use((_req, res) => res.sendStatus(404));
  // No stack traces or internal paths: malformed bodies and the like get a
  // short JSON error.
  // eslint-disable-next-line no-unused-vars
  app.use((error, _req, res, _next) => {
    const status =
      Number.isInteger(error?.status) &&
      error.status >= 400 &&
      error.status < 500
        ? error.status
        : 500;
    if (status === 500) console.error("Unhandled error:", error?.name);
    if (res.headersSent) return res.end();
    res.status(status).json({
      error: status === 500 ? "server_error" : "invalid_request",
      error_description:
        status === 500 ? "Something went wrong." : "The request was malformed.",
    });
  });
  return app;
}
