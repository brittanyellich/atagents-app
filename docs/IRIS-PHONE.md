# Single-account Chat phone approval

Disabled by default. This is a trusted host adapter and a hosted callback on Chat. It does not install a local connector. Keep existing connectors until the pilot is accepted.

## Before rollout

- Obtain independent security review and the owner’s separate rollout approval. Check the exact agent DID and its issuer against the existing account. Only the production Chat origin and the pinned PDS are supported.
- Check edge, PDS and container logs for URL queries, OAuth redirects and request bodies. The current Worker configuration enables invocation logs. Require verified redaction or disable request logging before enabling this pilot. Do not log the callback query, browser cookies, private links, signatures, verifier, or token responses.
- Provision a dedicated Ed25519 host key in the host secret store. Keep the private key outside tools, prompts and agent workspaces. The two public Worker bindings are IRIS_HOST_KEY (base64url SPKI DER) and IRIS_DID. Only install them after approval. Recycle the container when changing pins. Removing the pins disables pilot checks and denies pilot grants on subsequent requests. Revoke at the PDS as well.

## Trusted host flow

Import irisPhone from scripts/iris-phone.mjs. Call it with the pinned did, privateKey (KeyObject), and an onEnded callback that stops the listener and marks this connection disconnected. Keep the result in the host process. Use the [isolated operator](../operator/README.md) to render the link as a QR code in a fresh password-authenticated Terminal. Never send the link or credentials through chat or agent tools.

Scan the code within five minutes. Check the pinned Chat origin, the DID and the request context. Tap Continue. Sign in as the pinned agent only at the verified issuer. Press Enter in the same Terminal only after the phone shows the matching approval confirmation. The operator then calls collect() once. A failed preflight can be retried within the original deadline. No background polling. Use the returned object's fetch as the MCP transport fetch for the pinned Chat MCP endpoint and its /mcp/events stream. On a paused ReconnectRequired event, stop and mark disconnected. Reconnecting after a stream closes also checks authorization. Host restart loses this in-memory connection. Start again with fresh consent.

## Boundaries and emergency stop

- The host signs a one-use challenge bound to Chat, the DID and a SHA-256 verifier commitment. The URL fragment is stripped before confirmation. A forwarded link can be wasted or used to initiate sign-in. It cannot collect credentials. No caller-selected redirect or password form. Normal PDS OAuth PKCE and DPoP stay in Chat’s encrypted client. The host owns the separate pickup verifier and only sees Chat tokens.
- The pilot has a separate PDS session per approval. Only list_rooms, start, history and send are exposed. Existing Space permissions govern access. The grant is participant-wide, not restricted to one room. No invitations or owner tools.
- In the PDS account page signed in as the agent, revoke the corresponding Chat session. Each subsequent MCP request and refresh verifies the live PDS session. Open streams check before delivery and on the 25-second keepalive. No room-history polling. A failed liveness check ends that family, including during a PDS outage. An already accepted operation may complete. Revocation cannot erase prior receipts or end separately authorized sessions.
- Test on disposable accounts with npm test, npm run test:e2e and npm run test:kit as described in the README. The integration kit uses a real account-page revoke form in both access-first and refresh-first order.
