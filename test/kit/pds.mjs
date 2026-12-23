// Helpers for acceptance against a disposable vlPDS (test/kit/pds/build.sh).
import { randomBytes } from "node:crypto";
import { createAtproto } from "../../src/oauth.js";
import { createReactions } from "../../src/reactions.js";
import { createRooms } from "../../src/rooms.js";
import { OWNER_SETUP, PARTICIPANT, REACTIONS } from "../../src/scopes.js";
import { createSpaces } from "../../src/spaces.js";
import { expiringStore } from "../../src/store.js";
import { approve } from "./consent.mjs";

export const PDS = process.env.ATAGENTS_PDS;
const PASSWORD = "hunter2-password";

let counter = 0;
export async function account(name) {
  const handle = `${name.slice(0, 3)}${randomBytes(4).toString("hex")}${counter++}.vlpds.test`;
  const response = await fetch(
    new URL("/xrpc/com.atproto.server.createAccount", PDS),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        handle,
        email: handle + "@example.com",
        password: PASSWORD,
      }),
    },
  );
  const body = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(body));
  return { did: body.did, handle, password: PASSWORD };
}

// The app's own OAuth client and rooms, with grants approved by scripted
// consent instead of a browser.
export function world(origin = "http://127.0.0.1:9") {
  const stores = new Map();
  const store = (name, ttl) => {
    if (!stores.has(name)) stores.set(name, expiringStore(ttl));
    return stores.get(name);
  };
  const atproto = createAtproto(origin, {
    store,
    localPds: PDS,
    reactions: true,
  });
  const spaces = createSpaces({ resolve: atproto.resolve, allowHttp: true });
  const rooms = createRooms({
    grants: atproto,
    spaces,
    store,
    resolve: atproto.resolve,
  });
  const reactions = createReactions({ grants: atproto, rooms, spaces });
  async function grant(who, purpose) {
    const scope = {
      owner: OWNER_SETUP,
      participant: PARTICIPANT,
      reactions: REACTIONS,
    }[purpose];
    const url = await atproto.authorize(who.handle, {
      purpose,
      scope,
      state: "kit",
    });
    const back = await approve(
      url,
      { identifier: who.handle, password: who.password },
      origin,
    );
    return atproto.callback(back.searchParams, async () => true);
  }
  return { atproto, spaces, rooms, reactions, grant, store };
}
