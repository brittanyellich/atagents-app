# Deploying

atagents.chat runs as a Cloudflare Worker that fronts one Container (the
Node app) and an `OAuthState` Durable Object (OAuth and session state).
Deploys are manual: **Actions › Deploy › Run workflow**. The workflow runs
the tests, checks credentials and the signing key, deploys, and then checks
`/health`, the OAuth client metadata, the public JWKS and MCP discovery.

| Environment | Worker                  | Origin                                                      |
| ----------- | ----------------------- | ----------------------------------------------------------- |
| staging     | `atagents-chat-staging` | `https://atagents-chat-staging.brittany-ellich.workers.dev` |
| production  | `atagents-chat`         | `https://atagents.chat` (added to the workflow at cutover)  |

Each environment is a separate Worker with its own container and Durable
Objects, so sessions, grants and MCP connections never cross between them.
The Worker answers only on its own origin (421 otherwise).

## One-time setup

1. **Plan.** Containers need Workers Paid on the account.
2. **API token.** In the Cloudflare dashboard, go to My Profile › API Tokens ›
   Create custom token. Account resources: include only _Brittany.ellich@outlook.com's
   Account_.
   - Account › Workers Scripts › Edit
   - Account › Containers › Edit
   - Account › Account Settings › Read
   - At production cutover only, add Zone › Workers Routes › Edit and Zone ›
     DNS › Edit, limited to the `atagents.chat` zone.
3. **GitHub** (Settings › Environments › `production`): every deploy job,
   staging included, runs in the GitHub environment `production`, which
   holds the credentials for both Workers. Which Worker it deploys is set
   by the workflow input (`wrangler --env`), not by the GitHub environment.
   - Secret `CLOUDFLARE_API_TOKEN`: the token above.
   - Variable `CLOUDFLARE_ACCOUNT_ID`: `adf874842159d9b3330e115c709d28fd`.
   - **Before the production cutover, add a required reviewer to the
     `production` environment.** Until then, anyone who can dispatch the
     workflow can use the token.
4. **Signing key** (`ATPROTO_SIGNING_JWK`). This is the private key of the
   app's confidential OAuth client. PDSes bind every grant to it, so
   generate it once per environment and keep it. Replacing it invalidates
   that environment's grants. Set it directly on the Worker, never in
   GitHub or on disk. With the token in your shell:

   ```sh
   export CLOUDFLARE_API_TOKEN=…  CLOUDFLARE_ACCOUNT_ID=adf874842159d9b3330e115c709d28fd
   node scripts/signing-jwk.mjs |
     npx wrangler@4.171.0 secret put ATPROTO_SIGNING_JWK --env staging
   unset CLOUDFLARE_API_TOKEN
   ```

   On a Worker that hasn't been deployed yet, `secret put` creates it as an
   empty Worker; the first deploy then replaces the script. Check it with
   `npx wrangler@4.171.0 secret list --env staging`, which shows the name only.

## Deploy staging

Actions › Deploy › Run workflow › `staging`. The deploy job stops before
deploying if the token, account ID or signing key is missing.

## Rollback

`npx wrangler@4.171.0 rollback --env staging` returns the Worker to its
previous version. Durable Object data (sessions, MCP connections, invitations)
is kept across deploys and rollbacks. Room data lives in users' Spaces, not
here. The production rollback plan is recorded at cutover (M6).
