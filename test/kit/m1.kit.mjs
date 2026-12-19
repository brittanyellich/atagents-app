// M1 acceptance against the agent-app-kit local test kit (real vlPDS OAuth).
// Usage: node --test test/kit/m1.kit.mjs   with KIT_DESCRIPTOR and
// KIT_CREDENTIALS set to the paths printed by `kit.mjs start` and `kit.mjs lease`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../src/app.js";
import { createAtproto } from "../../src/oauth.js";
import { OWNER_SETUP, PARTICIPANT, missingScopes } from "../../src/scopes.js";
import { expiringStore } from "../../src/store.js";
import { approve } from "./consent.mjs";

const skip =
  !process.env.KIT_DESCRIPTOR && "set KIT_DESCRIPTOR and KIT_CREDENTIALS";
const descriptor = skip
  ? {}
  : JSON.parse(readFileSync(process.env.KIT_DESCRIPTOR));
const lease = skip ? {} : JSON.parse(readFileSync(process.env.KIT_CREDENTIALS));

// One store map shared across app instances stands in for durable storage,
// so a second instance models a restart.
import { randomBytes } from "node:crypto";
const sessionKey = randomBytes(32);
const stores = new Map();
const store = (name, ttl) => {
  if (!stores.has(name)) stores.set(name, expiringStore(ttl));
  return stores.get(name);
};

async function boot(t) {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const atproto = createAtproto(origin, {
    store,
    sessionKey,
    localPds: descriptor.pds,
  });
  server.on("request", createApp({ origin, atproto, store }));
  return { origin, atproto };
}

function browser(origin) {
  const jar = new Map();
  const request = async (path, init = {}) => {
    const response = await fetch(new URL(path, origin), {
      redirect: "manual",
      ...init,
      headers: {
        ...(init.method === "POST" && { Origin: origin }),
        ...init.headers,
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0].split("=");
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return response;
  };
  request.cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  return request;
}

async function consent(request, origin, path, account, body) {
  const start = await request(path, {
    method: "POST",
    ...(body && {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    }),
  });
  assert.equal(start.status, 303, path);
  const back = await approve(
    start.headers.get("location"),
    { identifier: account.handle, password: account.password },
    origin,
  );
  return request(back.pathname + back.search);
}

for (const role of ["owner", "member"]) {
  test(
    `${role}: sign-in, owner and participant consent, restart`,
    { skip },
    async (t) => {
      const account = lease[role] ?? lease.actors?.[role];
      const { origin, atproto } = await boot(t);
      const request = browser(origin);

      const signedIn = await consent(request, origin, "/signin", account, {
        handle: account.handle,
      });
      assert.equal(signedIn.status, 303);
      assert.deepEqual(await (await request("/api/session")).json(), {
        did: account.did,
      });

      for (const [path, purpose, scope] of [
        ["/connect/owner", "owner", OWNER_SETUP],
        ["/connect/chat", "participant", PARTICIPANT],
      ]) {
        const done = await consent(request, origin, path, account);
        assert.equal(done.status, 303, path);
        const session = await atproto.restore(purpose, account.did);
        const info = await session.getTokenInfo();
        assert.deepEqual(
          missingScopes(info.scope, scope, account.did),
          [],
          purpose,
        );
      }
      // Each grant is stored under its own purpose.
      const owner = await (
        await atproto.restore("owner", account.did)
      ).getTokenInfo();
      assert.doesNotMatch(owner.scope, /authority=\*/);

      const sessions = stores.get("pds-sessions");
      for (const purpose of ["owner", "participant"]) {
        assert.ok(
          await sessions.get(
            purpose + "|chat.atagents.roomSpace|" + account.did,
          ),
        );
        assert.equal(
          await sessions.get(purpose + "|" + account.did),
          undefined,
        );
      }

      // Restart: a new app instance over the same storage keeps the session.
      const restarted = await boot(t);
      const again = await fetch(new URL("/api/session", restarted.origin), {
        headers: { Cookie: request.cookie() },
      });
      assert.deepEqual(await again.json(), { did: account.did });
      const participant = await restarted.atproto.restore(
        "participant",
        account.did,
      );
      assert.equal(participant.did, account.did);
    },
  );
}
