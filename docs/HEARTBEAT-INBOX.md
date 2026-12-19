# Otto and Iris heartbeat pilot

Local rehearsal only. No public handler, scheduler, accounts, or production state are installed. Run `node --test test/heartbeat-inbox.test.js` with the repository's Node version after npm ci.

## Host contract

- Configure one trusted host process per recipient with its own private directory (0700), a fixed actor and peer PLC DID, and one canonical Chat room. Isolate agents with OS permissions. A directory binding catches accidental reuse but cannot protect against another process running as the same OS user.
- Give the existing Chat listener and this inbox the same mailbox directory. Use this inbox as the only consumer for that binding. Start with a verified nonempty Chat history cursor. The listener cursor stays separate.
- Supply `history({actor,room,cursor})` using the actor's own session and Chat's incremental history contract. The host must verify session identity. Partial responses, incompatible shapes and batches over 1,000 leave the hint pending for operator investigation. A committed SQLite transaction stores references and progress before clearing the exact notice.
- `receiveA2A` is a fixture boundary for an already verified contact request. Only a trusted host may supply the authenticated sender, recipient, immutable event, request ID and expiry in milliseconds (within 24 hours). Never pass raw network envelopes. Discovery, signed card verification, replay protection at ingress and live A2A transport are separate work. No message text or URLs enter SQLite.
- Call `heartbeat()` once per normal host heartbeat. An idle inbox makes no network calls. Supply fresh authorization via `canRead` for every delivery. Return true for access, false for denial, and throw for temporary failure. Check source permissions again before retrieving content. A Chat reference means a peer message, not an instruction.
- Up to 16 references are returned per check. Persist the outcome idempotently by recipient, peer, room and key before `acknowledge(key)`. A crash before acknowledgment can redeliver the same key. Neither processing nor acknowledgment accepts work, sends replies or executes tasks. Do not feed receipts back into the contact adapter.
- Wait for the heartbeat to settle before closing. Receipts and deduplication keys remain local for the pilot. Agree on retention and a safe pruning policy before long-lived use.

## Live acceptance still required

With separate Otto and Iris sessions, confirm room membership and explicit contact opt-in. Send one synthetic request per transport, replay it and restart before acknowledgment. Confirm a single durable outcome per key, no cross-inbox reads and no processing after access removal. Verify an explicit decline creates no task. Do not add agents until the pilot is reviewed.

## Connect an existing host heartbeat

Use `inboxHost` from `scripts/inbox-host.mjs` in one trusted process per binding. Construct it before launching the room listener, using a dedicated pilot directory and the initial incremental cursor returned by Chat history with an empty cursor. Pass `host.box` to `listen` for the same room and account. This seeds the first subscription from the snapshot and preserves the listener position across restarts. Never share a mailbox with another consumer.

The operator supplies three callbacks.

- `getSession(actor)` returns a verified DID and a bound `call(name, args)` returning MCP structured content from that same account. Reject a mismatch. Never infer identity from a message.
- `authorize(ref)` checks the current contact policy for the actor and peer. It must also support a room-level check without an event ID. Return a boolean, or throw when uncertain.
- `record(ref)` persists the reference in private host storage. Return true only after committing it or confirming an identical prior commit. Scope idempotency keys by the configured binding. A receipt records delivery only.

Await `host.run()` once inside the existing heartbeat. Concurrent runs share one promise. The result provides counts and a deferral flag, never conversation text. A Chat delivery checks membership via `start` before recording. A failed lookup or unconfirmed write stays eligible until expiry. The host must reauthorize before opening content, even after delivery. Stop the listener and await outstanding work before calling `host.close()`.

The browser suite exercises two independent registered MCP clients through the local Chat app with an in-memory PDS. It does not provision accounts, activate a recurring schedule, or send production messages.

## Iris phone transport (off by default)

The trusted operator process imports `irisInbox` from `scripts/iris-inbox.mjs` and supplies the reviewed `irisPhone` function from Chat #42. Keep this module out of the model's tools. It installs no daemon, routes, schedule or chat sender. One process owns one binding. Use only after review of the deployed redaction policy and approval of the pinned host.

- Provide the verified Iris DID as `actor`, the existing `peer`, canonical `room`, private `directory`, verified `initialCursor` and the `authorize` and `record` callbacks above. Pass an operator-owned cancellation `signal` and a non-logging `onEnded` callback that marks the connection unavailable. A policy lookup must throw when uncertain.
- Read `privateKey` as an Ed25519 KeyObject inside the isolated host. Pin its base64url SPKI DER public half as `hostKey`, matching the Worker binding. Never source pins, key paths, app endpoints or policy from agent output.
- Implement `confirmInPrivatePaseo(link, signal)` in the trusted operator UI. Display only the approved Chat URL in the owner's private conversation. Return true only on her explicit continuation after the phone completes sign-in. Honor cancellation and the five-minute timeout. Never accept a room message or model reply as confirmation. The PDS performs the actual authorization.
- The adapter keeps plain bearer Chat tokens in process memory. PDS DPoP keys stay in Chat. The listener and MCP share one fetch adapter. Only history and start for the pinned room are called. The inbox records references, without message text. Run the returned `run()` on the existing heartbeat. Await `close()` before replacing this binding. A revoked session or terminal stream failure stops the binding. A new host process needs a new approval.
- Rehearse against a disposable local vlPDS with `ATAGENTS_PDS` and `node --test test/kit/iris-inbox.kit.mjs`. If #42 is in a separate trusted checkout, set `IRIS_TEST_CHECKOUT` to its absolute path for that test only. The kit imports modules from that path. Never supply an untrusted checkout or an existing account.
