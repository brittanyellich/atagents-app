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
host or browser-supplied routing. Restrict the UI and management plane to the owner’s private
network. Only the separate redemption endpoint below is public. Network access alone grants no approval. The agent cannot deploy
this service, change its pins, read credentials or call an approval override.

Each owner operates their own relying party (RP) as a separate standard
service user on their dedicated Mac. No shared RP for coworkers. Before
enrollment, verify the phone bookmark and exact RP hostname in person.
Use an owner-only DNS zone with CAA, a separate registrar account and
hardware-protected administrator access. No agent has DNS or Cloudflare
edit rights, including inherited account-level access. The RP source release,
deployment credentials, TLS keys and renewal, signing keys, tunnel routing,
DNS, recovery accounts and admin devices must all be inaccessible to agents.
Exclude the Agents vault, agent CI, agent-accessible deploy tokens and local
workspaces. Require independently reviewed releases installed by the owner.
Block enrollment if any of those boundaries cannot be established.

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
key pinned by each host. A host can only respond to its owner’s initiation. Peers
cannot consume them. Membership, PDS grants and delegation remain independent
checks. No shared bearer token or refresh token crosses this boundary.

## How Chat reaches the service

Use online redemption. The Worker does not join the tailnet. A dedicated
outbound tunnel connects an isolated redemption gateway to a separate
public hostname outside the RP domain. Allow only an exact POST /redeem
with no query, redirects or other routes. The gateway has no route to the
UI or admin plane. Its sole local capability is a constrained redemption
operation over a private Unix socket. No generic reverse proxy.

Require edge mTLS with a per-owner Chat client certificate plus a Worker
signature over the method, audience, path, timestamp, nonce and body digest.
Pin the Worker public key at the gateway. Isolate that Worker, deployment
rights, client keys and release pipeline from agents before rollout. The
only body field is an opaque random 256-bit decision ID. Bound request
sizes, reject stale or repeated nonces atomically and rate limit per client.
Reject mismatched owner, app or pending transaction. Return only a signed,
expiring redemption receipt binding the nonce, decision, transaction digest,
host, epoch and audience. Chat verifies the pinned service signature against
its own pending transaction before issuing anything. Never log bodies,
authorization headers or IDs. A compromised tunnel can deny service but
cannot sign approvals. Unreachable, expired or ambiguous means no pickup
and no offline fallback. A lost response burns the decision.

## Owner initiation

Only the owner can select Start for a specific host and scope in the
authenticated private UI, with fresh user verification and CSRF protection,
or in a fresh password-authenticated local admin session. No SSH, chat,
agent event, startup or reconnect may initiate a request. In one durable
transaction enforce one outstanding request per host through redemption,
at most three starts per host per 15 minutes and ten per owner per hour,
including denied attempts. Never queue excess starts or reset on restart.
Return a signed single-use start ticket bound to owner, host, scope, epoch,
request ID and two-minute deadline. Deliver only on the mutually authenticated
private channel to the pinned host. The host checks the service signature,
recipient, epoch and deadline and consumes the ID in durable storage before
contacting Chat. The service atomically matches the ticket digest and all
bound fields to its outstanding row when accepting the signed request. No
later step can extend the ticket deadline. Reject unsolicited or replayed requests
before displaying any prompt. Show “Didn't start this? Deny and revoke”
to cancel, invalidate the host mapping, revoke its sessions and require
local re-pairing. Denial and revocation are never rate limited by starts.

## One request on the phone

1. After verifying the ticket, the host generates a random 32-byte challenge and signs a versioned,
   canonical request (RFC 8785 JSON). Include the start ticket digest, challenge, ticket request ID,
   host key ID, owner and agent DIDs, app origin, PDS issuer, audience,
   operation, sorted exact scopes, canonical room, peer, policy version,
   hash of the pending Chat transaction, issue time and expiry within two
   minutes. Keep the pending transaction private. Commit the signed request
   before notifying the service over authenticated TLS.
2. The service validates the host signature and current owner mapping. Send
   an optional generic push hint. Open the bookmarked approval site on the
   phone. Authenticate the owner to view only their requests. Show the
   verified agent, host, target, permissions, duration and requested action.
   Resolve handles and DIDs independently. Escape all untrusted display
   strings. Never rely on agent-supplied names for identity. Render only
   from the immutable request and receipt that feed the challenge. Confirm
   their digest again at submission. Any change requires a fresh start.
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
   and blocks subsequent use via the host’s private online epoch check.
   The service also sends a signed revocation to Chat with durable retries.
   Chat tokens stay confined to the isolated host. A crash after consumption requires a fresh request.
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
later move. Follow the dedicated M1 guide in the owner’s Crate at
`projects/agents-on-atproto/host-macbook-setup.md`. No remote shell confirmation.

Before rollout test two unrelated owners, two agents per owner, swapped
requests, changed room or scope, stale policy, simultaneous approvals,
replayed assertions, hostile origins, revoked devices, offline host, process
restart, lost responses and log scrubbing. Require Hugo and owner sign-off.

## Open decision for Brittany before enrollment

Neither mode is enabled. Hugo recommends a device-bound FIDO2 security key
such as a YubiKey over NFC. The other option is synced passkeys with Advanced
Data Protection and security keys protecting the Apple Account. Verify that
account policy independently. WebAuthn cannot prove ADP or account recovery
settings. For synced mode the owner must inspect both account settings
on a trusted device at enrollment and after recovery or account changes,
and record only the outcome and date. This is an owner attestation, not
continuous technical enforcement. Suspend approval on known policy loss.
Block enrollment until the owner selects and verifies a policy.

Check signed backup eligibility (BE) and backup state (BS) at registration
and every assertion. Require BE=0 and BS=0 for device-bound mode. For the
synced option require BE=1 and BS=1. Fail closed on a policy mismatch or
changed eligibility. Neither flags nor counters prove a specific phone or
key model. Apply the selected policy to recovery credentials too.
