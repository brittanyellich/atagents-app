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
