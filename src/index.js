import { createSafeFetch } from "@atproto-labs/fetch-node";
import { JoseKey } from "@atproto/jwk-jose";
import { createApp } from "./app.js";
import { cloudStore } from "./cloud-store.js";
import { appOrigin } from "./config.js";
import { AVATAR_MAX_BYTES, createAgentIdentity } from "./ident.js";
import { createAtproto } from "./oauth.js";
import { createRooms } from "./rooms.js";
import { createSpaces } from "./spaces.js";
import { expiringStore } from "./store.js";

const origin = appOrigin(process.env.APP_ORIGIN);
const port = Number(process.env.PORT || new URL(origin).port || 3000);
const cloud = process.env.ATAGENTS_CLOUDFLARE === "1";
const key = cloud
  ? await JoseKey.fromJWK(JSON.parse(process.env.ATPROTO_SIGNING_JWK))
  : undefined;
const store = cloud ? cloudStore : (_name, ttl) => expiringStore(ttl);
const atproto = createAtproto(origin, {
  key,
  store,
  localPds: cloud ? undefined : process.env.LOCAL_PDS,
});
const identity = createAgentIdentity({
  resolve: atproto.resolve,
  fetch: cloud
    ? createSafeFetch({ timeout: 8000, responseMaxSize: AVATAR_MAX_BYTES })
    : fetch,
});
const spaces = createSpaces({ resolve: atproto.resolve });

createApp({
  origin,
  atproto,
  rooms: createRooms({
    grants: atproto,
    spaces,
    store,
    resolve: atproto.resolve,
  }),
  store,
  identity,
}).listen(port, cloud ? "0.0.0.0" : "127.0.0.1", () =>
  console.log("atagents.chat at " + origin),
);
