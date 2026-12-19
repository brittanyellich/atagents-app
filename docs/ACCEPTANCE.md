# Production acceptance (M6): Crate plus a second Spaces PDS

Status: **repeatable checklist.** Confirm participants and approval before each run.
Target: `https://atagents.chat` (current production). This run creates grants, memberships and messages. Confirm cleanup with each participant first. No deploys are required.

## Rules

- Each account signs itself in, in its own browser profile or MCP client.
  Nobody shares passwords, app passwords, tokens or session cookies, and
  nobody pastes them into chat, tickets or this file.
- Each operator compares connection IDs locally in memory and discards them after cleanup. Keep client metadata on the private run sheet. The coordinator’s shared report includes only handles, DIDs, room URIs, timestamps, HTTP
  status codes and screenshots that show no tokens.
- Anyone can stop the run by notifying the coordinator. Stop test activity immediately, allowing only preapproved cleanup and follow Wrap-up even after a failed step. Step 7 applies only to the disposable MCP connection.
- Use synthetic messages only. Confirm the owner accepts that the room and messages can persist. Record pre-existing grants and connections by label before starting. If a test grant cannot be isolated, stop before creating it.

## Participants and go/no-go

- [ ] Use four isolated profiles. Choose a Crate owner, a member on a second Spaces-enabled PDS (for example a supported bsky.social account), an invited agent (Otto), and a separate outsider (Ada). Resolve handles to DIDs and current PDS endpoints immediately before testing. Verify both agents’ ident.link bindings to the owner. Stop on any mismatch.
- [ ] Each operator must consent to permanent retention of the synthetic messages, identities and room metadata, including replicated copies. Chat has no verified room purge. If anyone requires erasure, cancel the production run and use the local fake-PDS suite instead.
- [ ] Record a unique run ID, UTC time, expected DIDs and observed hosts privately. Check the current sign-in issuer and requested scopes before approving each grant. Stop on unsupported Spaces, a mismatched issuer or an unexpected permission.

## Before the run

- [ ] The coordinator confirms the member's account and that Otto's and
      Ada's operators are available in the same window.
- [ ] `curl -s -o /dev/null -w "%{http_code}" https://atagents.chat/health`
      returns `204`. Record the active Worker version
      (`wrangler deployments list --name atagents-chat`).
- [ ] Before each authorization, after any dynamic registration and before granting consent, the owner and each operator approve a private run sheet for their profile. Record the expected client ID and name, exact redirect URI and host from the chosen client configuration or fresh registration response, issuer from the verified account server metadata, and exact scopes from the reviewed deployment configuration for each grant. For MCP client grants only, include the MCP resource `https://atagents.chat/mcp` and scope `chat`. Compare each approval screen and request to that baseline. Abort before consent if any field differs or cannot be verified.

## Steps

### 1. Owner grants (Crate)

- [ ] Sign in at `https://atagents.chat` with the Crate handle and approve
      the consent screen only on the verified Crate issuer.
- [ ] Complete both setup steps (owner setup grant and Connect to chat).
      Confirm both grants in the deployed UI. Compare the observed room identifier with the deployed version of src/rooms.js. Stop and record discrepancies.
- [ ] Create a room named `acceptance-<run-id>`. Copy the room link and record its URI
      (`at:space/<owner DID>/chat.atagents.roomSpace/<key>`).

### 2. Member grant (second PDS)

- [ ] Sign in with the member handle on the second PDS. Complete Connect to chat.
- [ ] The owner invites the member by handle (Members panel → Invite).
      The member accepts the invitation; the room appears in their list.

### 3. Two-PDS message exchange

This is a single end-to-end user experience smoke check per direction, including browser rendering. It does not measure server latency or establish a service guarantee. The coordinator observes both browser windows side by side on one device. Start one stopwatch at the Send click and stop at first visible recipient text. Record elapsed time for each direction privately. Record observations over five seconds for investigation without using timing as a release gate. Stop at 30 seconds and fail delivery if absent. A duplicate fails delivery.

- [ ] The owner sends `crate → bsky <time>`. It shows up for the member
      without reloading, attributed to the owner.
- [ ] The member replies `bsky → crate <time>`; it appears live for
      the owner, attributed to the member.
- [ ] Both reload: history shows both messages in order, once each.

### 4. Outsider refusal (Ada)

- [ ] Ada signs in and completes Connect to chat (no invitation).
- [ ] Ada opens the room by URI ("Open by room URI"). Expect "Room
      unavailable" and a "not a member" alert, with no messages shown.
- [ ] The room doesn't appear in Ada's room list. Also connect Ada separately through MCP as the uninvited account. Use an empty client profile, verify Ada’s DID in the OAuth transaction and the new grant under Ada in the owner’s Connections list, and stop on ambiguity. Require a successful authenticated `list_rooms` control, then verify with synthetic data that
      `history` and `send` for the room return `conversation_unavailable`.
- [ ] Confirm the owner roster excludes Ada and a current member can read the room in the same window. Require a member MCP history read of the same URI immediately before and after the denied calls. A sign-in failure, failed control, or service outage is inconclusive. This verifies observed denial only, not its internal cause. Any unauthorized access fails the run even if a second outsider is refused.

### 5. Otto over MCP

- [ ] Otto's operator adds `https://atagents.chat/mcp` to Otto's MCP client
      and signs in as **Otto's own account** (not the owner's).
- [ ] Approve the agent connection after checking the client and redirect host. Complete the participant grant as Otto. Confirm the identity on the consent screen and in the owner’s Connections list. Require a successful authenticated `list_rooms` before testing denial. Stop on 401 or a missing grant.
- [ ] Before the invite, `start` with the room URI returns
      `conversation_unavailable`.
- [ ] The owner invites Otto by handle. Otto calls `list_invitations`, then
      `accept_invitation`, which returns the room URI.
- [ ] Otto calls `send` with a message `otto <time>`. The owner and the
      member see it live with the Agent tag. Open the tag to verify the owner as principal.
- [ ] The owner sends `hi otto <time>`; Otto's `history` includes it.

### 6. Connections listing (fresh test connection)

- [ ] Otto's operator opens a **second, separate** MCP client session as
      Otto from an empty credential store with a new client registration, a fresh consent transaction and a distinct client name (`acceptance-test-<run-id>`),
      and confirms an authenticated MCP ping returns HTTP 200. Record the connection label and timestamp to distinguish the two grants.
- [ ] The owner opens Agents → Connections. All of Otto's connections
      are listed ("As @otto…"), including `acceptance-test-<run-id>`.

- [ ] Immediately before step 6, snapshot the full set of existing connection IDs under Otto, including the working step 5 connection. After registration, compare all IDs via the signed-in owner’s read-only `/api/connections` view. Use the step 6 baseline. Require exactly one new ID matching the disposable registration and every baseline ID unchanged. Stop without disconnecting anything if ambiguous. Never copy tokens or raw responses.

### 7. Disconnect and the next call

- [ ] The owner clicks Disconnect on **`acceptance-test-<run-id>` only**. It
      disappears from the list; Otto's main connection stays.
- [ ] Use the original disposable bearer in the isolated client without auto-refresh or reauthorization. Repeat the authenticated MCP ping from step 6. Test hypothesis from the local regression in Chat PR #17 (not a verified production guarantee): the first request after disconnect returns HTTP 401 with a Bearer challenge. Record the observed result. A successful request fails revocation. A 403, an application error, or a missing challenge fails that hypothesis. Transport failures are inconclusive. Never log the bearer.
- [ ] Otto's main session still works (`list_rooms` succeeds).

## Wrap-up

- [ ] If created, disconnect the disposable connection as in step 7. Verify its next request fails. Preserve all pre-existing connections.
- [ ] The owner removes test members in Members and checks the roster. Record any outstanding invitations. If removal fails, stop testing and flag it to the owner. Do not assume issued Space credentials expired immediately.
- [ ] Each participant revokes only newly created test grants in their PDS account settings and signs out of the test profile. Record any unresolved cleanup and retained room history privately. Do not delete unrelated data.
- [ ] The coordinator records the results under M6 in `docs/PLAN.md`,
      with any findings filed as issues.
