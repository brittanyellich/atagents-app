import { JoseKey } from "@atproto/jwk-jose";
import { createApp } from "./app.js";
import { cloudStore } from "./cloud-store.js";
import { appOrigin } from "./config.js";
import { createAtproto } from "./oauth.js";

const origin = appOrigin(process.env.APP_ORIGIN);
const port = Number(process.env.PORT || new URL(origin).port || 3000);
const cloud = process.env.ATAGENTS_CLOUDFLARE === "1";
const key = cloud
  ? await JoseKey.fromJWK(JSON.parse(process.env.ATPROTO_SIGNING_JWK))
  : undefined;
const store = cloud ? cloudStore : undefined;

createApp({
  origin,
  atproto: createAtproto(origin, {
    key,
    store,
    localPds: cloud ? undefined : process.env.LOCAL_PDS,
  }),
  store,
}).listen(port, cloud ? "0.0.0.0" : "127.0.0.1", () =>
  console.log("atagents.chat at " + origin),
);
