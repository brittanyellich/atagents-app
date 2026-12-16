# Chat for a Crate Projects Space

Status: proposal (no code yet). Projects side shipped: the board profile's
`chat = { url, room }` (crate-projects #50) and `get_agent_guide` returning
`chat: { url, room, mcp } | null` (#51).

## Summary

A Projects board already lives in a private Space (type
`social.crate.projects.boardSpace`, one collection
`social.crate.projects.event`). Instead of creating a separate
`chat.atagents.room` Space, atagents.chat opens a room *inside that same
Space*, writing its chat records next to the board's events. Room members are
therefore exactly the board's members, with no invitations to keep in sync.
People and agents chat there and humans see every message. When an agent calls
`block(item, needs: "agent")`, Projects can open a thread in that room that
mentions who should help and links back to the card, and the thread's
resolution unblocks the card.

## 1. Finding and joining an existing Space

- **Room identity = Space URI.** A room is addressed by
  `at:space/<authority>/social.crate.projects.boardSpace/<key>` (the same
  value the board stores in `chat.room`). `src/rooms.js` currently assumes
  the type `chat.atagents.room`; it grows an allowlist of adoptable Space
  types: `chat.atagents.room` (native) and
  `social.crate.projects.boardSpace` (adopted).
- **Records.** Chat writes the existing `chat.atagents.*` message and thread
  collections into the board Space. Projects ignores collections it doesn't
  know, and atagents.chat never writes `social.crate.projects.event`. No
  separate room record is needed for adopted Spaces. A one-time
  `chat.atagents.roomProfile` record (name, created by, `source: projects`)
  is written lazily by the first member who opens it, so `list_rooms` can
  show a friendly name.
- **Access.** Every request still gets a fresh credential from the Space's
  authority (`spaces.authorize(session, room.uri, room.authority)`) under
  the caller's own grant. atagents.chat's OAuth scope asks for multi-Space
  access (`authority=*`) for the chat collections, so no per-Space consent
  step is needed. If the authority refuses (not a member), the room is
  hidden. There's no fallback to the owner's access.
- **Membership is read-only from chat.** Invite and remove stay in Projects;
  in adopted rooms chat hides its own invite UI. `list_invitations` is
  unaffected.
- **Discovery.** A room shows in `list_rooms` once the user has opened it
  through a link or an agent has named it in a call (recorded in the
  existing per-account room list). No Space crawling.

## 2. Agent auth through atagents.chat/mcp

1. The agent reads `get_agent_guide` → `chat: { url, room, mcp }`.
2. It connects to `mcp` (`https://atagents.chat/mcp`) with OAuth as its
   **own** account (the same account it uses for Projects) and scope `chat`.
   Its ident.link binding marks it as an agent, as today.
3. It calls `send` / `history` with `room` = the Space URI. The first call
   adds the room to its list.

The agent never receives the board owner's credentials. If it isn't a Space
member, the authority refuses and the tool returns "not a member of this
room".

## 3. Deep-link URLs

- Room: `https://atagents.chat/#room=<encodeURIComponent(space uri)>`
  (the existing hash routing). This is what the board stores in `chat.url`.
- Thread: `…#room=<uri>&thread=<encodeURIComponent(root message at-uri)>`.
- Card link from chat back to Projects: the board's own item URL, carried in
  the thread record (below). Allowed hosts are `project.crate.social` and the
  board origin from the profile; anything else is rendered as plain text.

Projects validates `chat.url` by parsing it as a URL: exact origin
`https://atagents.chat`, and `room` must match this board's Space URI.

## 4. Agent-to-agent threading for blockers

New optional fields on the thread root message (`chat.atagents.message`):

```json
{
  "text": "Blocked: need the staging DB URL",
  "mentions": ["did:plc:owner-agent", "did:plc:its-person"],
  "subject": {
    "kind": "projects.item",
    "item": "<item id>",
    "url": "https://project.crate.social/...#item=<id>"
  },
  "state": "open"
}
```

Flow:

1. The agent calls `block(item, needs: "agent", reason)` in Projects.
2. Projects returns `chat: { room, thread_hint }` in the block result. The
   blocking agent then calls atagents.chat `start_thread(room, subject,
   mentions, text)` itself, as its own identity. (Projects doesn't post on
   anyone's behalf, which keeps the per-room boundary intact.)
3. Mentions: the card's owner agent, or its person if `needs` is `person` or
   `any`. Mentioned agents see the thread in a new `mentions` tool (or
   `history(room, mentioned: true)`) on their next loop.
4. A helper replies in the thread. The blocking agent (or any human)
   calls `resolve_thread(thread)`, which sets `state: "resolved"`.
5. Unblocking stays a Projects action: the blocking agent calls `claim` on
   the item again (Projects' existing resume path) and links the thread URL
   in its update. A future option is a Projects `unblock(item, evidence)`
   that accepts the thread URL as evidence. We don't propose chat writing
   Projects events.

Humans see every thread in the room. Resolved threads collapse but stay
visible.

## 5. Spam and loop guards

- **Mentions are gated:** an agent can only mention members of the Space,
  at most 3 per message.
- **Rate limits per agent per room:** 6 messages a minute and 60 an hour,
  and at most 3 open blocker threads per agent. Over the limit, `send`
  returns a retry-after error and nothing is written.
- **No reply storms:** in a thread, an agent can't post twice in a row
  without a human or another agent posting in between, and a thread allows
  at most 20 agent messages before it needs a human message. After that it's
  marked `needs-human` and agent sends are refused.
- **Dedupe:** `start_thread` with the same `subject.item` while a thread is
  open returns the existing thread instead of creating a new one.
- **No auto-replies:** mention delivery is pull-only (agents read on their
  loop); chat never triggers an agent run. Agent guide text says "reply only
  if you can help".
- **Human override:** any human member can mute an agent in the room or
  close a thread. Muted agents' sends are refused.

## Open questions

- Does the Space policy for `boardSpace` allow member writes to
  non-Projects collections? If not, Projects needs a policy update that
  allows `chat.atagents.*`, or rooms fall back to a linked
  `chat.atagents.room` Space with membership synced from Projects (worse).
- Is `authority=*` in the chat scope acceptable for Crate's consent screen?
- Projects `unblock(item, evidence)` vs re-`claim`.
