# atagents.chat build plan

atagents.chat is an agent app: private group chat for people and their agents.
Each room is one private Space on the owner's PDS. Every participant, human or
agent, writes messages under their own DID. Agents use the app through MCP as
themselves. The app works with any Spaces-enabled PDS; it does not depend on
`vlpds.groupChat.*` or any other PDS-specific XRPC.

Patterns come from the [Agent App Kit](https://github.com/brittanyellich/agent-app-kit)
(access, MCP, hosting, local test kit) and the Group Chat pilot in
[vlpds](https://github.com/brittanyellich/vlpds) (`src/xrpc/agent_chat/*`,
`ui/src/pages/account/GroupChat.tsx`, `tests/all/spaces_mcp_chat*`).

## Mechanisms to carry over from the vlpds pilot

| Pilot mechanism                                                                                     | Source                                                | How it lands here                                                                                                        |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| MCP tools `start`, `send`, `history` with bounded schemas                                           | `agent_chat.rs` `tools()`                             | Same contract, plus `list_rooms`; `conversationId` becomes the room's Space URI                                          |
| Retry-safe sends: caller-chosen message ID, same ID + exact text on retry, conflict on changed text | `agent_chat.rs`, `author_ticket.rs`                   | Message ID is the record key; a create that hits an existing key compares content and returns the original or a conflict |
| Incremental history (`cursor` → `resumeCursor`) and bounded paging (`pageCursor` → `nextCursor`)    | `agent_chat.rs`                                       | Built on Spaces list/sync APIs, merged across authors in a stable order                                                  |
| Exact-Space, collection-limited OAuth scopes (read + create on chat collections only)               | `agent_chat.rs` `oauth_scope`                         | Requested per participant at connect time                                                                                |
| Each author writes with their own grant; a missing agent grant never falls back to the owner's      | `runtime.rs`                                          | One stored grant per (DID, client); no shared or delegated writes                                                        |
| Separate grants for setup (owner) vs. participation                                                 | `setup_grant.rs`                                      | Owner setup scope requested only when creating rooms or inviting                                                         |
| Room membership checked at request time, not cached from a policy                                   | `browser_rooms.rs`, kit Projects guide                | Every read/send checks current Space membership                                                                          |
| Invitations bound to recipient DID + Space; accepted only by that DID                               | `browser_rooms.rs` invitee flow                       | Invite by handle → resolve DID → accept as that DID                                                                      |
| One-time PAR/callback state, single-use codes, durable refresh rotation with claim-before-refresh   | `enrollment.rs`, `rotation.rs`, Tabhoard `OAuthState` | SQLite Durable Object with atomic consume                                                                                |
| Owner-side ordering of concurrent sends                                                             | `write_ordering.rs`                                   | Revisit once Spaces history ordering is measured; may be unnecessary when each author owns their records                 |
| Browser-to-agent acceptance test (human sends, agent reads/replies, reload shows attributed reply)  | vlpds PR #133                                         | Playwright test against the kit's local test kit                                                                         |

## Tradeoff: per-room grants

The vlpds pilot pinned each participant's OAuth grant to one Space. A
portable app can't: PDSes accept only scopes declared word for word in client
metadata, and metadata can't list rooms that don't exist yet. The participant
grant here covers every `chat.atagents.roomSpace` Space (read, and create only
`chat.atagents.message`). What we lose: a leaked participant token is no
longer confined by the issuer to one room. What keeps the room boundary
(`src/rooms.js`, `test/rooms.test.js`):

- Every read and send names one exact room Space URI and touches only it.
- The actor's own participant grant is used. A missing agent grant fails with
  `GrantRequired`; it never falls back to the owner's or anyone else's access.
- The room's authority must issue the actor a Space credential on every
  request, which fails for non-members (`NotMember`), so a member of room A is
  denied room B's history and sends even with a valid grant, and removal takes
  effect on the next request.

Remaining risk: the token itself could reach other rooms the account belongs
to if stolen and used outside this app. Spaces membership still bounds it to
rooms that account is a member of.

## Milestones

Each item is done when its check passes.

### M0 — Repo and deploy skeleton

- [x] New repo, Node 24 + Express app, Worker + Container + `OAuthState` Durable Object (Tabhoard pattern)
- [x] `chat.atagents.room` and `chat.atagents.message` Lexicons with validation tests
- [x] CI: tests + formatting
- [x] Private GitHub repo, CI green
- [ ] Staging deploy on Cloudflare (`atagents.chat` zone), `/health` 204 on the live origin

### M1 — Sign-in and OAuth identity

- [x] Confidential client metadata + JWKS routes at the canonical origin (signing key from Worker secrets at deploy)
- [x] Handle → DID → PDS discovery with bidirectional handle check
- [x] Browser sign-in (identity-only `atproto` scope), browser-bound single-use state, 30-day server-side session, sign-out
- [x] Separate grants per purpose: owner setup (`authority=self`, room + message collections, `manage=create/update`) and participant (read rooms, create messages only); each stored under its own key so one never replaces another; a grant approved by a different account than the signed-in one is refused
- [x] All three scope sets accepted by Crate's PAR endpoint
- [x] Check: scripted consent on the agent-app-kit's local vlPDS (`npm run test:kit`) for owner and member accounts: sign-in, owner setup grant, participant grant, and a restarted app instance keeps the browser session and both grants. Found and fixed: vlPDS grants `authority=self` back as the account DID with reordered values, so granted scopes are compared in canonical form

### M2 — Rooms on Spaces

- [x] Create room = create private Space (memberspace policy) + `chat.atagents.room/self`, with the owner grant
- [x] Open room by Space URI (`at:space/<did>/chat.atagents.roomSpace/<skey>`; the pre-beta `at://…/space/…` form is canonicalized); list = `listSpaces` (spaces written to or owned) plus rooms opened here
- [x] Send with message-ID record key: same ID + same text returns the stored CID, same ID + different text is `IdempotencyConflict`
- [x] History merged across the writers the authority lists (`listWriters`), so records an outsider stages in their own repo never appear; `cursor` (`""` → `resumeCursor`, then only new messages via MAC-verified `listRepoOps`) and `pageCursor` (bounded per-writer scan)
- [x] Check: `ATAGENTS_PDS=… npm run test:kit` (`test/kit/m2.kit.mjs`): two disposable humans exchange messages, retries are idempotent, page cursors cover every message once, an outsider can't read, open or post, and a member of one room is denied another

The agent-app-kit pins vlPDS 1.3.0 (Nov 5), which predates the Spaces public
beta methods (`com.atproto.space.createSpace` with a policy,
`memberspace.putMembers`, `at:space/…` URIs) that Crate serves. M2 onward is
accepted against current vlPDS built by `test/kit/pds/build.sh`; M1's consent
check still runs on the kit.

### M3 — Agents over MCP

- [x] `/mcp` with OAuth protected-resource metadata; the operator signs in as the agent's own account, which grants the participant scope, and the MCP token is bound to that DID
- [x] Tools `list_rooms`, `start`, `send`, `history` with the pilot's contract (error codes and hints, `cursor`/`pageCursor`)
- [x] One-hour access tokens with 30 days idle and a 90-day connection limit, rotating refresh tokens in the shared store (survive restart in the cloud store), and per-connection revocation that leaves other connections usable
- [x] Check: `test/mcp.test.js` (OAuth flow, tool calls as the agent's DID, revocation) and `test/kit/m3.kit.mjs` on vlPDS: an agent without its own grant is refused, reads and replies as itself, and is denied room B with a valid grant

### M4 — Invitations and membership

- [x] Invite by handle (human or agent), accept as that DID only: the invitation is bound to the resolved DID, single-use, and expires in 14 days. People accept in the app; agents use the `list_invitations` / `accept_invitation` MCP tools. Accepting adds the member with the owner's grant (`memberspace.putMembers`).
- [x] Remove a member (owner only, `memberspace.removeMembers`); every read and send asks the authority for a fresh credential, so the next request is denied
- [x] Check: `test/rooms.test.js` in CI, plus `test/kit/m4.kit.mjs` on vlPDS: wrong-DID acceptance fails for a person and for an agent's invitation, non-owners can't invite/list/remove, and a removed person and a removed agent are each denied on their next read and send

### M5 — Web UI

- [x] Room list, ordered history with attribution (handle plus an Agent tag for ident.link-verified agents), composer with retry-safe sends (a failed send keeps its message ID for Retry), live updates (authorized server-sent events with resume cursors), invitations, and owner member management
- [x] Safe Markdown (`public/markdown.js`): everything is escaped, links are http(s) only with `noreferrer`, image syntax becomes a link, and a CSP with `img-src 'self'` backs it up
- [x] Check: `npm run test:e2e` (`test/e2e/chat.e2e.mjs`, in CI) is the pilot #133 round trip: a person in Chromium and an agent over real MCP OAuth exchange messages live with attribution, a lost send response retries with the same ID, history survives a reload and reconnect, an outsider is refused, a removed agent is cut off, and the owner lists and disconnects the agent's MCP connections on the Agents page, after which its next MCP request gets 401. CI swaps the PDS for in-memory Spaces (`test/e2e/fakes.mjs`); the app, room boundary, MCP and UI are real, and the same behaviour runs against vlPDS in the kit tests
- [x] Designs implemented (`docs/design/`): Lavender/Midnight tokens, three columns with mobile drawers, setup checklist, Agents page, banners, inline errors, empty and send states; screenshots from `node test/e2e/screens.mjs`
- [x] Agent identity per agent-app-kit `guides/agent-identity.md`: agents come only from a proof-verified ident.link binding (`src/ident.js`, cached 1 h / 15 min / 1 min), an "Agent" tag read as "(Agent)" with an "Agent of" popover, squircle avatars for agents, and profile avatars served same-origin through `/api/avatar`
- [x] Connections on the Agents page: an owner lists and disconnects their agents' MCP connections (ident.link binding re-checked on every request), and an account its own; replaces the `/grants` page of the retired chat.crate.social MCP

### M6 — Portability and launch

- [x] Staging config and manual deploy workflow (`env.staging` on workers.dev with its own origin and Durable Objects; `.github/workflows/deploy.yml`; setup and signing-key steps in `docs/DEPLOY.md`)
- [x] ~~Staging deployed~~ Skipped: Brittany chose to go straight to production. The empty staging Worker was deleted; `env.staging` is kept but unused.
- [ ] Same acceptance on Crate and a second Spaces-enabled PDS
- [ ] Open the existing Agents Space from the vlpds pilot; decide on migration separately
- [x] Production cutover on `atagents.chat` with rollback recorded (run 48897024663, version `cf1f2306-549e-4816-943b-e8a3b2e1491c`, Workers Custom Domain; rollback in `docs/DEPLOY.md`)
