# One-room Chat alerts

This opt-in OAuth capability works with any runtime that can consume server-sent events (SSE). Chat does not launch a process or choose an agent. A separate, locally trusted adapter makes that decision. The server flag `CHAT_EVENT_GRANTS=1` is off by default. Enabling it, approving a connection and running a wake trial are separate decisions.

## Consent and stream

1. Use the existing Chat authorization-code flow with PKCE S256. In the authorization request send exactly `scope=chat:events` and a separate `room` parameter containing one URL-encoded canonical `at:space/<owner DID>/chat.atagents.roomSpace/<key>`. Use the same query or form as the other authorization parameters. The resource is the Chat origin's `/mcp`. Require the consent screen to show the exact room and scope. Stop if either is missing. Chat enforces the one-room limit on the listener. Consent also stores a PDS participant session on the Chat server for that account. That session can read and post in rooms the account belongs to. Existing participants already grant Chat this access. For a fresh account, approving alerts gives Chat that access for the first time. Revoking the listener token leaves the separate PDS session in place.
2. Check the returned scope is exactly `chat:events`. Keep the bearer in memory outside prompts, logs and command arguments. It lasts at most 30 minutes and has no refresh token. Never fall back to a full Chat token.
3. Send `GET /mcp/events?room=<encoded canonical URI>` with the bearer in the Authorization header. Disable redirects and automatic reconnect. No other query parameters or Last-Event-ID are accepted. Wait for `ready` before arming. The server snapshots writer revisions in memory and skips history. For a newly visible or returning writer with no saved revision, the first observed revision becomes the baseline. This can miss the message that first made the writer visible. A disconnected stream has no replay guarantee.
4. On disarm close the stream and revoke the token through the standard OAuth revocation form using the client ID and token in the body. Verify denial server-side. Closing the stream alone does not revoke the grant.

Only this event can trigger an adapter. The values below are schematic.

```text
event: new-message
data: {"room":"<room URI>","sender":"<sender DID>","rkey":"<record key>","cid":"<record CID>"}

```

The stream excludes the subscribing account's own messages. It includes other writers even without a mention. Normal Chat streams retain their existing mention behavior. The event grant cannot call tools, acknowledge, post, read text, or read or write a client cursor. Chat checks the connection and membership before each hint. Ignore comments and readiness frames. Stop on pause, access loss, expiry, errors or EOF.

## Runtime boundary

An adapter for Paseo or another runtime such as Languid can match the pinned room and sender, reject self, atomically claim one turn and disarm before asking its local runtime to wake one fixed agent with a constant instruction. Use a durable one-shot claim, a deadline and a kill switch. Never use event data as instructions or a destination. The listener holds no content-reading grant.

The awakened agent independently uses its approved read-only PDS connection to verify the exact author, room, rkey, CID and arm-time nonce. A mismatch produces only a local no-match receipt. An alert alone proves neither authorship nor permission to act. The [Paseo adapter](../scripts/paseo-wake.mjs) is an offline rehearsal with synthetic pins and injected transports. No live Paseo integration or Languid adapter is included. Each runtime needs its own security review before a trial.

## Offline Paseo rehearsal

Run `node --test test/paseo-wake.test.js`. The test feeds synthetic SSE bytes into the adapter and simulates one idle host. It needs no login, listener installation, real IDs or daemon. There is no CLI or network transport. The adapter ignores environment variables and never falls back to a general Chat session.

- A reviewed private build must pin the server, agent, reader and sender DIDs, canonical room and unique trial ID. Check both DIDs independently and reject self. Keep the SQLite file in a private, persistent directory outside the agent workspace. Never replace it to retry. Only its first arm wins, including across crashes. Keep a private timestamped trial receipt, without message content or credentials.
- The operator supplies an exclusive, already validated events-only source. It must pin the authenticated account, origin, grant family, room and exact scope, refuse redirects and stop on abort. It must never refresh or reconnect. The 30-minute limit starts before opening. After ready, show the random nonce once to the operator over a private channel for a single post. Only a digest goes to the verifier.
- The first matching identifier hint spends the turn even if the record later fails verification. Before dispatch the adapter aborts the stream and requires evidence of denial for the exact revoked family. The test simulates that evidence. A live source must obtain it from the server. A timeout, disconnect or missing evidence requires manual cleanup.
- The host must atomically enforce idle, read-only, no write tools, no auto-approval and no pending permissions at dispatch. It must enforce the deadline and kill signal through acceptance. A status check followed by a raw Paseo prompt is insufficient because a busy target may queue or steer. The test host models this boundary. A reviewed live implementation is still required. Only the constant prompt and compiled target go to Paseo. Route the immutable reference through a separate trusted local channel to the read-only verifier. A missing or ambiguous receipt is never retried.

## Disarm checklist for a separately approved trial

1. Abort the controller on kill, expiry, permission change, error or completion. Stop the process and unload any trial job. Verify neither remains. Preserve the spent claim and tuple digest privately, discard the nonce and verify a restart cannot re-arm.
2. Verify revocation as described above. Record the server-side denial, time and trial reference. If the listener crashed, revoke that exact connection from the account's connected clients. Never record bearer values, raw frames or the nonce.
3. For a fresh test account, sign in to that account's PDS settings, open **Connected apps**, match the newly created Chat participant session by client, grant time and scopes against the pre-trial baseline, and revoke only that session. Reload and verify it is gone, then sign out of the test profile. If ambiguous, stop for owner review. Leave existing participant sessions untouched. Record cleanup separately from event-token revocation.

Deployment, enabling the flag, grant consent and the trial each require separate owner approval.

## Notify-only executable (manual, separate from wake)

`scripts/notify-only.mjs` requires an explicit `--notify-only` and an interactive
terminal. It has no runtime client, no dispatch and no credential fallback.
It registers a public client named **Chat notify-only trial** with only the
authorization-code flow, PKCE S256, no client secret, and one exact callback
at `http://127.0.0.1:<ephemeral port>/cb`. The operator verifies the account
and full room on consent. The token response does not attest the account DID.
Use an isolated browser profile on the same machine and an unrecorded terminal.
Use a trusted Node executable with no runtime flags and unset `NODE_OPTIONS`
entirely. Even an empty value blocks startup. This guard cannot undo code
loaded before the entry point runs. Never paste the URL into an agent or a chat.

One exclusive local database claim precedes registration. Owner-reviewed
pins supply the exact room, sender and recipient account. Directory mode is
0700, files 0600. A same-user process can delete the claim, but a subsequent
attempt still requires new consent. No restart or automatic retry is allowed.
On ready, coordinate one message privately. The displayed marker is for the
human only. A matching identifier hint cannot attest message content.

The event bearer has one grant family and no refresh. After the first matching
hint, timeout or cancellation, revoke that exact bearer. Only a previously
ready stream followed by HTTP 401 on the same request before expiry while the
flag remains enabled counts as denial evidence. On a crash, lost response or
inconclusive result follow the disarm checklist above. Keep evidence private.

In the private cleanup record, note that the public dynamic client registration
(**Chat notify-only trial**) remains after revocation. Record the registration
time and whether grant removal was verified. The client has no secret and
registration alone gives no access. Check the participant session separately.
