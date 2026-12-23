import { createPublicKey } from "node:crypto";
import { createHash, randomBytes } from "node:crypto";
import { createEvents } from "./events.js";
import { createSafeFetch } from "@atproto-labs/fetch-node";
import { JoseKey } from "@atproto/jwk-jose";
import { createApp } from "./app.js";
import { cloudStore, signingSecret } from "./cloud-store.js";
import { appOrigin } from "./config.js";
import { AVATAR_MAX_BYTES, createAgentIdentity } from "./ident.js";
import { createAtproto } from "./oauth.js";
import { createReactions, reactionStage } from "./reactions.js";
import { createRooms } from "./rooms.js";
import { createSpaces, RESPONSE_MAX_BYTES } from "./spaces.js";
import { drain } from "./shutdown.js";
import { expiringStore } from "./store.js";

const origin = appOrigin(process.env.APP_ORIGIN);
const port = Number(process.env.PORT || new URL(origin).port || 3000);
const cloud = process.env.ATAGENTS_CLOUDFLARE === "1";
const key = cloud
  ? await JoseKey.fromJWK(JSON.parse(process.env.ATPROTO_SIGNING_JWK))
  : undefined;
const store = cloud ? cloudStore : (_name, ttl) => expiringStore(ttl);
// Keys derived from the signing key (no new secret). Rotating the signing
// key makes stored upstream sessions unreadable: people sign in again.
const signing = cloud
  ? signingSecret(process.env.ATPROTO_SIGNING_JWK)
  : undefined;
if (cloud && !signing)
  throw new Error("ATPROTO_SIGNING_JWK must be a private key.");
const derived = (label) =>
  createHash("sha256").update(label).update(signing).digest();
// Off unless set; see reactions.js for the order of release.
const reacting = reactionStage(process.env.CHAT_REACTIONS);
const atproto = createAtproto(origin, {
  reactions: reacting.declared,
  key,
  store,
  localPds: cloud ? undefined : process.env.LOCAL_PDS,
  sessionKey: key ? derived("atagents.chat pds-sessions v1\n") : undefined,
});
const identity = createAgentIdentity({
  resolve: atproto.resolve,
  fetch: cloud
    ? createSafeFetch({ timeout: 8000, responseMaxSize: AVATAR_MAX_BYTES })
    : fetch,
});
// Repo hosts come from DID documents anyone can publish: HTTPS to public
// addresses only, no redirects, bounded bodies.
const spaces = createSpaces({
  resolve: atproto.resolve,
  fetch: cloud
    ? createSafeFetch({ timeout: 15000, responseMaxSize: RESPONSE_MAX_BYTES })
    : fetch,
  allowHttp: !cloud,
});

// Room-bound notify tokens: a key derived from the signing key in the
// cloud (no new secret), a random one locally.
const notifySecret = key
  ? derived("atagents.chat notify-token v1\n")
  : randomBytes(32);
let events;
const rooms = createRooms({
  grants: atproto,
  spaces,
  store,
  resolve: atproto.resolve,
  notify: (room) => events.registration(room),
  changed: (room, change) => events.changed(room, change),
});
events = createEvents({
  rooms,
  origin,
  secret: notifySecret,
  resolveHandle: async (did) => (await atproto.resolve(did))?.handle,
});

// Off until both rollout pins are configured on the production Chat origin.
const iris =
  cloud &&
  origin === "https://atagents.chat" &&
  process.env.IRIS_HOST_KEY &&
  process.env.IRIS_DID
    ? {
        did: process.env.IRIS_DID,
        pds: "https://pds.crate.social",
        publicKey: createPublicKey({
          key: Buffer.from(process.env.IRIS_HOST_KEY, "base64url"),
          format: "der",
          type: "spki",
        }),
      }
    : undefined;
const server = createApp({
  eventGrants: process.env.CHAT_EVENT_GRANTS === "1",
  iris,
  ...(reacting.read && {
    reactions: createReactions({
      grants: atproto,
      rooms,
      spaces,
      changed: (room, change) => events.changed(room, change),
    }),
    canReact: reacting.write,
  }),
  origin,
  atproto,
  rooms,
  store,
  identity,
  events,
  version: process.env.CHAT_VERSION,
}).listen(port, cloud ? "0.0.0.0" : "127.0.0.1", () =>
  console.log("atagents.chat at " + origin),
);
process.on("SIGTERM", drain(server, events, atproto));
