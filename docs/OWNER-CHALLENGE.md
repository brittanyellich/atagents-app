# Owner-approved Chat pickup

This is a private adapter contract. There is no HTTP mount or automatic fallback to the earlier agent sign-in flow.

1. A trusted operator supplies the owner and agent DIDs, exact issuer, client, redirect and resource, the dedicated Ed25519 approval key and the independently verified receipt TLS public-key digest. Only the host has the signing key. The host and Chat must obtain the same OAuth request commitment from their authenticated setup context.
2. The host generates a fresh 32-byte verifier. Chat receives its SHA-256 commitment and the OAuth commitment as canonical unpadded base64url. Only an authenticated, rate-limited owner request may call `begin`. The PDS controls the single pending slot.
3. The PDS adapter must return the exact compact UTF-8 JSON strings for the challenge and its committed review terms from the same reservation. The PDS private start route returns both strings. Preserve them verbatim across the authenticated bridge. Never send these bytes through the browser, logs or model context. The host and Chat each check local intent, purpose, pins, participant scope and expiry. The host signs only the original challenge bytes.
4. Chat takes the pending proof once, verifies the signature and calls `verifyHost` for the same digest. The PDS must authenticate the owner afresh against that request. Keep the browser device binding server-side. A signed host challenge alone grants nothing.
5. After owner confirmation, Chat atomically consumes the pickup ticket before calling `redeem`. Use the shared durable store across workers. The adapter must match the digest to the original browser transaction, decode the verifier to bytes, and redeem the three PDS records. Require authenticated server responses, exact audience and participant policy, and no redirects. Store upstream credentials encrypted in Chat. Return only a fresh opaque session reference with the validated metadata to the internal caller. Never expose that reference as an MCP bearer credential.
6. A lost response or failed redemption requires a new approval. Do not retry pickup. The next integration must enforce the short authority lease before activating a participant session. Room access still requires membership. `start` opens an existing room only.

No URLs, bodies, credentials, commitments or signatures belong in diagnostics. Reject unsigned browser callbacks and keep the verifier off the phone. The tests use a synthetic PDS adapter and disposable keys.

### Interoperability checks

The pilot accepts distinct PLC DIDs only. Keep the PDS, Chat and host clocks synchronized. A future creation time fails closed, and the first expiry ends the request. Production must supply the Durable Object store with atomic delete-and-return across isolates. The in-memory store is for isolated tests only.

Keep `test/fixtures/chat-approval-v1.json` byte-identical to `tests/fixtures/chat-approval-v1.json` in vlpds. Its synthetic identities and fixed time exercise the real Rust serializers and the Chat verifier. When changing the wire format, review both fixtures together and run both test suites before activation.

## Chat authority leases

The fixture SPKI is a synthetic Ed25519 public key exported as DER SPKI and encoded as unpadded base64url. Generate a replacement with Node's generateKeyPairSync("ed25519").publicKey.export({type:"spki",format:"der"}).toString("base64url"). Retain no private material.

The authenticated redemption adapter must return the original RP approval epoch (a 32-byte base64url identifier) alongside the private session. Never substitute the latest epoch. Pickup now returns an in-process participant capability. No raw session goes to the caller.

Chat challenges the independent relying party (RP) at pickup and on demand after expiry. The RP signs the exact UTF-8 JSON array in authority-lease.js with a dedicated pinned Ed25519 key only after checking current authorization, matching the registered configuration, approval digest, session commitment and unchanged epoch in one consistent read. Never use a general signing oracle. The last field is a fresh 32-byte nonce. The deadline starts before sending the challenge, so transport delay consumes the 60-second budget without trusting the RP clock. No background network polling. A failed renewal closes the capability. Discard leases on restart.

## Per-call authorization

The private dispatcher calls the authenticated PDS adapter on every operation, even within one lease. The adapter must resolve the opaque handle to its sealed family, call vlpds authorize with the family ID, current token and exact action, then return only the corresponding agent participant session. Reject failures and ambiguous replies. Never cache a positive authorization or fall back to account-wide grants.

Each invocation uses fresh room admission. Listing checks every candidate, including remembered rooms. Start only opens an existing membership. Each Spaces call, room cache write and change notification checks the lease first. An accepted effect cannot be rolled back by a later stop. This path supports bounded operations only. Future streams need a fresh check on each delivery and immediate disconnect on abort.

Authenticated transports, cleanup of withheld grants and live routing remain prerequisites. The dispatcher tests use synthetic adapters.

## Receipt key separation

Provision the sender's public self-signed leaf certificate on the host and in Chat alongside its independently reviewed SHA-256 SPKI digest (unpadded base64url here, lower-case hex in the receipt service). Use the same digest bytes for the PDS controller. Never copy the sender's private key. The approval key and RP key must each differ from this TLS key. Renew the leaf before expiry. A key change requires reviewing all three pins together. The certificate identifies the key to exclude from approval signing. The separate signed host challenge proves possession of the approval key.

## Stop and recovery

Stop blocks new dispatch. A previously issued Space credential can remain valid at the authority for up to 600 seconds with its in-memory key. Discard both on stop. A direct OAuth request must fail immediately after stop.

An interrupted rotation may have spent its refresh token. After 60 seconds the next attempt removes the stale claim by conditional write and requires fresh owner consent. No automatic reconnect.

## Private Chat client

`chatApproval` in `src/owner-adapter.js` composes the challenge flow with three
separate TLS 1.3 clients and the default durable ticket store. There is no
public route. Each peer needs a fixed HTTPS origin, a trust anchor, an
independently reviewed SHA-256 SPKI pin (unpadded base64url) and its own
client certificate and private key. The receiving services must require and
allowlist the corresponding client identities. Do not reuse receipt keys.

The trusted owner entry point must authenticate and rate-limit initiation.
Pass a single-use owner ticket as the third argument to `begin`. Only the
PDS consumes it. The bridge never receives a browser session. The PDS binds the
ticket to the exact pickup and OAuth commitments and rejects expiry or reuse.
Never forward a browser cookie, owner token or password through Chat.

The bridge accepts fixed POST operations under `/v1/chat/`. The client
expects JSON and status 200. Start returns the original challenge and terms.
A separate host-only client sends proof to its own service at `/v1/chat/prove`
and requires the verified digest and a true verified flag. After proof, Chat
uses the encrypted participant session to POST directly to the pinned issuer
at `/account/chat/participant/<digest>` with no query or redirect. The SDK
signs the exact URL and method with the participant DPoP key. The JSON body
contains only `connection`, the same per-approval ID used for the commitment
and bound store. The PDS resolves the session internally. Never expose its
identifier or signing material. Wait for 204 and successful pickup staging
before showing the owner prompt. On early failure show “Try again” and
require manual re-entry. Never resubmit a password automatically.

The bridge receives only `{digest, verifier, oauth}` for redemption. Redeem returns
the original grant metadata, opaque session, family and approval epoch.
Authorize takes only the opaque session and action. It must return the live
PDS decision with the stored family, digest, DID, OAuth commitment and
expiry in milliseconds. Only the independent RP receives the attest request.
No redirects or automatic retries are permitted.

Before activation, wire the authenticated owner entry point, direct binding route, host proof, bridge and RP
services and verify them together against the PDS. The private client alone
does not provide these services or enable the pilot.

## Legacy enrollment

Only the trusted host may call `hostEnrollment`, once per explicit owner intent.
Use the reviewed local owner, agent, issuer, public key and receipt pins.
The pinned host-only mTLS service maps the two fixed `/v1/chat/enrollment/` operations to the corresponding private routes. Return the untouched challenge string in `{challenge}` and acknowledge proof with `{verified:true}` only on PDS success. Read the exact challenge bytes from the authenticated host-only PDS connection
at `/private/chat/enrollment/challenge`. Submit only the resulting signature to
`/private/chat/enrollment/prove` over that channel. The PDS alone receives
the final agent password. This helper neither opens a socket nor grants access.

After a failed bind the slot can remain occupied for up to 5 minutes.
Neither Chat nor the bridge can release it. Before activation measure the
12 authorizations per minute against real dispatch volume and verify every
consumer handles opaque base64url sessions without a legacy hex parser.
