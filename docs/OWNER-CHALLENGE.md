# Owner-approved Chat pickup

This is a private adapter contract. There is no HTTP mount or automatic fallback to the earlier agent sign-in flow.

1. A trusted operator supplies the owner and agent DIDs, exact issuer, client, redirect and resource, the dedicated Ed25519 approval key and the independently verified receipt TLS public-key digest. Only the host has the signing key. The host and Chat must obtain the same OAuth request commitment from their authenticated setup context.
2. The host generates a fresh 32-byte verifier. Chat receives its SHA-256 commitment and the OAuth commitment as canonical unpadded base64url. Only an authenticated, rate-limited owner request may call `begin`. The PDS controls the single pending slot.
3. The PDS adapter must return the exact compact UTF-8 JSON strings for the challenge and its committed review terms from the same reservation. The current PDS controller returns only the challenge. Expose the terms through an authenticated private adapter before use. Never send these bytes through the browser, logs or model context. The host and Chat each check local intent, purpose, pins, participant scope and expiry. The host signs only the original challenge bytes.
4. Chat takes the pending proof once, verifies the signature and calls `verifyHost` for the same digest. The PDS must authenticate the owner afresh against that request. Keep the browser device binding server-side. A signed host challenge alone grants nothing.
5. After owner confirmation, Chat atomically consumes the pickup ticket before calling `redeem`. Use the shared durable store across workers. The adapter must match the digest to the original browser transaction, decode the verifier to bytes, and redeem the three PDS records. Require authenticated server responses, exact audience and participant policy, and no redirects. Store upstream credentials encrypted in Chat. Return only a fresh opaque session reference with the validated metadata to the internal caller. Never expose that reference as an MCP bearer credential.
6. A lost response or failed redemption requires a new approval. Do not retry pickup. The next integration must enforce the short authority lease before activating a participant session. Room access still requires membership. `start` opens an existing room only.

No URLs, bodies, credentials, commitments or signatures belong in diagnostics. Reject unsigned browser callbacks and keep the verifier off the phone. The tests use a synthetic PDS adapter and disposable keys.

### Interoperability checks

The pilot accepts distinct PLC DIDs only. Keep the PDS, Chat and host clocks synchronized. A future creation time fails closed, and the first expiry ends the request. Production must supply the Durable Object store with atomic delete-and-return across isolates. The in-memory store is for isolated tests only.

Keep `test/fixtures/chat-approval-v1.json` byte-identical to `tests/fixtures/chat-approval-v1.json` in vlpds. Its synthetic identities and fixed time exercise the real Rust serializers and the Chat verifier. When changing the wire format, review both fixtures together and run both test suites before activation.
