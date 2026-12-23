# Deploying

atagents.chat runs as a Cloudflare Worker that fronts one Container (the
Node app) and an `OAuthState` Durable Object (OAuth and session state).
Deploys are manual: **Actions › Deploy › Run workflow**. The workflow runs
the tests, checks credentials and the signing key, deploys, confirms that the
new container is running, and then checks `/health`, the OAuth client
metadata, the public JWKS and MCP discovery.

| Environment | Worker                  | Origin                                                     |
| ----------- | ----------------------- | ---------------------------------------------------------- |
| production  | `atagents-chat`         | `https://atagents.chat` (Workers Custom Domain)            |
| staging     | `atagents-chat-staging` | `https://<staging-worker>.<account-subdomain>.workers.dev` |

Each environment is a separate Worker with its own container and Durable
Objects, so sessions, grants and MCP connections never cross between them.
The Worker answers only on its own origin (421 otherwise). The deploy
workflow targets production only; the staging config is kept but unused.

## One-time setup

1. **Plan.** Containers need Workers Paid on the account.
2. **API token.** In the Cloudflare dashboard, go to My Profile › API Tokens ›
   Create custom token. Account resources: include only the intended account (`<account-email>`).
   - Account › Workers Scripts › Edit
   - Account › Containers › Edit
   - Account › Account Settings › Read
   - Zone › Workers Routes › Edit and Zone › DNS › Edit, limited to the
     `atagents.chat` zone (the deploy attaches the custom domain and its
     DNS record).
3. **GitHub** (Settings › Environments › `production`): the deploy job
   runs in the GitHub environment `production`, which holds the credentials.
   - Secret `CLOUDFLARE_API_TOKEN`: the token above.
   - Variable `CLOUDFLARE_ACCOUNT_ID`: `adf874842159d9b3330e115c709d28fd`.
   - **Add a required reviewer to the `production` environment.** Without
     one, anyone who can dispatch the workflow can use the token.
4. **Signing key** (`ATPROTO_SIGNING_JWK`). This is the private key of the
   app's confidential OAuth client. PDSes bind every grant to it, so
   generate it once per environment and keep it. Replacing it invalidates
   that environment's grants. Set it directly on the Worker, never in
   GitHub or on disk. With the token in your shell:

   ```sh
   export CLOUDFLARE_API_TOKEN=…  CLOUDFLARE_ACCOUNT_ID=adf874842159d9b3330e115c709d28fd
   node scripts/signing-jwk.mjs |
     npx wrangler@4.171.0 secret put ATPROTO_SIGNING_JWK
   unset CLOUDFLARE_API_TOKEN
   ```

   On a Worker that hasn't been deployed yet, `secret put` creates it as an
   empty Worker; the first deploy then replaces the script. Check it with
   `npx wrangler@4.171.0 secret list`, which shows the name only.

## Deploy

Actions › Deploy › Run workflow › `production`. The deploy job stops before
deploying if the token, account ID or signing key is missing.

**Run the Deploy workflow after changing any secret or setting too,**
including the signing key. The change alone can take 5 minutes or more to
reach people, and nothing confirms that it did.

Settings that aren't secret belong in `vars` in `wrangler.jsonc`. A deploy
deletes any that were only set in the Cloudflare dashboard. It keeps secrets.

### Replacing the container

Cloudflare doesn't stop a running container when a new version is deployed. The
Worker does, on the first request the new version handles:

1. Each container is labelled with the Worker version that started it. Every
   deploy, secret and setting makes a new version.
2. If the labels differ, the old container gets SIGTERM. It ends event streams,
   which reconnect, and finishes open requests. It also finishes saving any
   account sign-in or token refresh, even if whoever asked has gone. After 20
   seconds it is stopped regardless.
3. The new container starts. Requests wait for it.

A busy Worker can keep running old code for 30 seconds after a deploy
(`code_update_strategy` in `wrangler.jsonc`).

`/health` answers with `X-Atagents-Version`, set by the container itself. The
deploy job asks for up to 5 minutes until it matches. If the job fails there,
the new Worker is live but the container isn't confirmed: look for
`container_` events in the Worker's logs.

### State hardening (gateway header, sealed sessions)

No new secret is needed: both keys are derived from `ATPROTO_SIGNING_JWK`.

- **State gateway header.** The container sends `x-atagents-state`, a hash of
  the signing key. `StateGateway` refuses requests without it (403), and
  refuses everything if the signing key is missing (503). The Worker and the
  container image ship in the same deploy. After the signing key changes, a
  container still running with the old one gets 403s until it's replaced (see
  above). Requests fail during that window; nothing falls back to
  unauthenticated.
- **Sealed upstream sessions.** `pds-sessions` values are written as
  AES-256-GCM (`aes-256-gcm/v1`), bound to their store key. Plaintext values
  written before this release are still read so nobody is signed out. They
  are replaced on the next write and expire within the store's 100-day TTL. A
  value that won't decrypt reads as missing, and that person signs in again.
  After 100 days, pass `acceptLegacy: false` to `sealedStore` to stop
  reading plaintext.
- **Rotating the signing key** changes both keys. Stored sessions then
  become unreadable, so everyone reconnects their room and agent grants.
  MCP connections stay listed but return `GrantRequired` until then.

## Rollback

After the state hardening release, rolling back to an earlier version breaks
stored upstream sessions. Older code can't read sealed values, so people
have to sign in and reconnect.

`npx wrangler@4.171.0 rollback` returns the production Worker to its
previous version. Durable Object data (sessions, MCP connections, invitations)
is kept across deploys and rollbacks. Room data lives in users' Spaces, not
here.
Rollback does not detach the custom domain.

A rollback isn't confirmed by the workflow, and can take 5 minutes to reach a
busy Worker. Check that `/health` gives the version you rolled back to. A version from before containers were labelled
never replaces a running one, and gives no version: it takes over only after 2
minutes without requests or open streams.

## OAuth logging and token handling

Keep `observability.redact_query_string` enabled for every environment. The
callback URL can contain `code`, `state` and `iss`. On an approved rollout,
verify with synthetic query values that invocation logs hide them. Check
upstream PDS logs and any other log sinks separately. This setting cannot
remove historical entries or sanitize application log messages.

For the proposed Iris phone pilot, the trusted host receives plain bearer
Chat access and refresh tokens. Anyone holding a valid bearer token can use
it. Keep both in host memory and out of prompts, links and logs. The PDS
DPoP keys stay in Chat's encrypted OAuth session storage. The host signing
key authenticates the approval request. It does not bind the bearer tokens
to the host.
