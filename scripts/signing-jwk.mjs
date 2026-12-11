// Prints a new ES256 private JWK for the app's confidential OAuth client
// (ATPROTO_SIGNING_JWK). Pipe it straight into `wrangler secret put`; don't
// save it to disk. The public half is served at /oauth/jwks.json.
import { JoseKey } from "@atproto/jwk-jose";

const key = await JoseKey.generate(
  ["ES256"],
  "atagents-" + Date.now().toString(36),
);
process.stdout.write(JSON.stringify(key.privateJwk));
