# Proposed phone approval for an agent host

Status: design only, pending Hugo’s review. No RP, credential or grant exists
because of this document. The current Iris pilot keeps its existing local
Terminal ceremony on the main Mac. The change below replaces that confirmation
only. It cannot make a PDS authorize an owner as a different account.

## Trust boundary and enrollment

Each agent has a separate hidden standard OS user, host signing key, mailbox,
session and private audit log. A separately isolated approval service serves
one owner on a stable owner-controlled HTTPS hostname. Pin its exact origin
and use that hostname as RP ID. No wildcard, shared parent RP, proxy-selected
host or browser-supplied routing. Restrict ingress to the owner’s private
network. Network access alone grants no approval. The agent cannot deploy
this service, change its pins, read credentials or call an approval override.

On the Mac, a fresh password-authenticated administrator ceremony binds an
owner DID and opaque WebAuthn user handle to the owner’s phone. Verify the
owner independently against the PDS. Pair in person using a short-lived
single-use enrollment challenge and compare the phone credential fingerprint
on the trusted console before activation. Require user verification and
presence at registration and assertion. Store credential ID, public key,
owner, RP, backup state and revocation epoch in the private service. Register
a recovery authenticator in person. Never accept a credential registered by
an agent, a chat link, or an existing browser session alone.

Register each agent host’s public key against its owner, agent DID and
permitted Chat policy at this same boundary. The service has its own signing
key pinned by each host. A host can request only its own approvals. Peers
cannot consume them. Membership, PDS grants and delegation remain independent
checks. No shared bearer token or refresh token crosses this boundary.

## One request on the phone

1. The host generates a random 32-byte challenge and signs a versioned,
   canonical request (RFC 8785 JSON). Include challenge, unique request ID,
   host key ID, owner and agent DIDs, app origin, PDS issuer, audience,
   operation, sorted exact scopes, canonical room, peer, policy version,
   hash of the pending Chat transaction, issue time and expiry within two
   minutes. Keep the pending transaction private. Commit the signed request
   before notifying the service over authenticated TLS.
2. The service validates the host signature and current owner mapping. Send
   an optional generic push hint. Open the bookmarked approval site on the
   phone. Authenticate the owner to view only their requests. Show the
   verified agent, host, target, permissions, duration and requested action.
   Require a signed, short-lived Chat completion receipt over the transaction
   hash, host key, agent DID and approved scopes. Verify against a pinned
   Chat key before moving pending to confirmable. Bind its digest into the
   assertion challenge and signed decision. This requires a new Chat API.
   No OAuth URL, code or capability in notifications. Refuse framing, third
   party scripts, cross-origin submissions and cached pages.
3. On explicit Approve, use a maintained WebAuthn library with challenge
   SHA-256 of a canonical tuple of signed request and completion receipt
   digest, including the random nonce.
   Verify the exact challenge, webauthn.get type, HTTPS origin, RP ID hash,
   absence of cross-origin embedding, signature, user presence, verification,
   allowed credential and owner binding including user handle when present.
   A passkey authenticates the origin and challenge. The authenticator does
   not independently render the transaction, so the approval UI is trusted.
4. In one transaction check pending state, policy, epochs and expiry again,
   then consume the challenge exactly once. Sign a short-lived decision
   binding request digest, recipient host, owner, credential epoch and unique
   decision ID. Deliver through the authenticated host channel. On duplicate
   delivery return the same decision only to that host. A denial cancels.
5. The host checks the pinned service signature, complete local request,
   fresh revocation state and current permissions. Atomically consume before
   single-use pickup. At pickup Chat must synchronously redeem the decision
   at the service in a transaction serialized with epoch changes. Fail closed
   if unreachable. A later revocation invalidates even a just-issued session
   and blocks subsequent use via an online epoch check. A crash after consumption requires a fresh request.
   On expiry, disconnect without verification, ambiguous pickup, revocation
   or mismatch, stop and revoke any acquired Chat grant. Never fall back to
   Enter for a passkey-required request. Never automatically replay consent.

## Operations and review gates

Phone controls list active hosts, grants and credentials per owner. Deny,
unlink or revoke invalidates pending requests and bumps the applicable
epoch. Stop affected host sessions and revoke Chat and PDS grants separately.
Require fresh online authorization before acting after disconnection.
Record outcome, timestamps and opaque references privately. Export only
receipt IDs. Exclude assertions, secrets and URLs from logs and traces.

Mac-only steps are initial OS isolation, trusted enrollment, recovery after
loss of all authenticators, and host replacement. Recovery requires fresh
admin authentication, removal of lost credentials and re-pairing. A dedicated
updated Mac with FileVault, automatic updates, Find My, separate admin
credentials and no agent runtime, synced files or developer checkout is a
later move. Do not enable remote shell confirmation in the pilot.

Before rollout test two unrelated owners, two agents per owner, swapped
requests, changed room or scope, stale policy, simultaneous approvals,
replayed assertions, hostile origins, revoked devices, offline host, process
restart, lost responses and log scrubbing. Require Hugo and owner sign-off.
Initially reject backup-eligible credentials and require an enrolled
device-bound authenticator. Confirm phone support before rollout. Allowing
synced passkeys requires a separate owner decision. Backup flags and signature counters alone cannot establish
which physical phone approved. Decide who operates the RP and how each
coworker verifies its origin and recovery path before enrollment.
