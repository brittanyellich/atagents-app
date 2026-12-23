import { admitFailure, grantFailure, needsReconnect } from "./diagnostics.js";
import { isValidDid, isValidRecordKey } from "@atproto/syntax";
import { randomBytes } from "node:crypto";
import { readReaction } from "./reaction-record.js";
import { MESSAGE, REACTION, ROOM, SPACE_TYPE } from "./scopes.js";
import { paginate } from "./spaces.js";
import { MAX_TTL } from "./store.js";

const MESSAGE_ID = /^[a-z0-9]{1,64}$/;
const PAGE_SIZE = 16;

export class RoomError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

// A room is one private Space: at:space/<owner DID>/chat.atagents.roomSpace/<skey>.
// The pre-beta form at://<owner DID>/space/chat.atagents.roomSpace/<skey> is
// accepted and canonicalized.
export function parseRoom(uri) {
  const text = String(uri ?? "");
  const match =
    /^at:space\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(text) ??
    /^at:\/\/([^/]+)\/space\/([^/]+)\/([^/]+)$/.exec(text);
  if (
    !match ||
    !isValidDid(match[1]) ||
    match[2] !== SPACE_TYPE ||
    !isValidRecordKey(match[3])
  )
    throw new RoomError("InvalidRoom", "Not a chat room Space URI.");
  return {
    uri: `at:space/${match[1]}/${SPACE_TYPE}/${match[3]}`,
    authority: match[1],
    skey: match[3],
  };
}

// Old room references can outlive a change of Space type in durable storage.
// Never reinterpret a legacy key as a different Space.
function currentRoom(uri) {
  try {
    return parseRoom(uri).uri;
  } catch (error) {
    if (error.code !== "InvalidRoom") throw error;
    return undefined;
  }
}

const encode = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function decode(cursor, space) {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (value?.v === 1 && value.space === space) return value;
  } catch {}
  throw new RoomError("InvalidCursor", "That cursor is not for this room.");
}

function message(repo, record) {
  return {
    authorDid: repo,
    messageId: record.rkey,
    cid: record.cid,
    text: record.value?.text,
    createdAt: record.value?.createdAt,
  };
}

const order = (a, b) =>
  String(a.createdAt).localeCompare(String(b.createdAt)) ||
  a.authorDid.localeCompare(b.authorDid) ||
  a.messageId.localeCompare(b.messageId);

const failed = (error) =>
  new RoomError("Unavailable", "The room's PDS did not answer.", {
    cause: error,
  });

// A PDS's own 4xx answer is passed on with its message; anything else is
// the PDS being unavailable.
const rejected = (error, what) =>
  error?.status >= 400 && error.status < 500
    ? new RoomError("PdsRejected", what + ": " + error.message, {
        cause: error,
      })
    : failed(error);

// Rooms on Spaces. Every read and send goes through admit():
//  - the caller names one exact room, and only that room is touched;
//  - the actor's own participant grant is used, never another identity's
//    (an agent without a grant is refused, not served with the owner's);
//  - the room's authority must issue this actor a credential for this Space
//    on every request, which fails for anyone not currently a member.
// The OAuth participant grant itself covers every chat.atagents.roomSpace Space
// (PDSes can't pin a grant to one key), so this check is the room boundary.
const INVITE_TTL = 14 * 86400_000;

// A room authority's 429 for authorizeSpaceSync (Crate: 300 an hour per
// account and authority, fixed window). Every room of that authority shares
// the deadline, which is kept in the durable store so a restart honors it.
const COOLDOWN_MIN = 5;
const COOLDOWN_MAX = 3600;
const COOLDOWN_FALLBACK = 60;
export const cooldownSeconds = (retryAfter) =>
  Number.isFinite(retryAfter)
    ? Math.min(COOLDOWN_MAX, Math.max(COOLDOWN_MIN, Math.ceil(retryAfter)))
    : COOLDOWN_FALLBACK;
const limitedBy = (error) =>
  error?.status === 429 || error?.error === "RateLimitExceeded";
// Which deadline a 429 sets: the room authority's credential issuance is
// limited per actor and authority; the participant's own PDS
// (getDelegationToken) per actor, across every authority.
const cooldownKey = (error, actor, authority) =>
  !limitedBy(error)
    ? undefined
    : error.step === "authorizeSpaceSync"
      ? actor + " " + authority
      : error.step === "getDelegationToken"
        ? actor + " pds"
        : undefined;

// `notify(roomUri)` gives the push registration to carry on an admission
// (or nothing); `changed(roomUri, change)` hears what happened in a room.
export function createRooms({
  grants,
  spaces,
  store,
  resolve,
  notify = () => undefined,
  changed = () => {},
  check = () => {},
}) {
  const known = store("rooms-known", MAX_TTL);
  const invites = store("invites", INVITE_TTL);
  const inbox = store("invite-inbox", INVITE_TTL);
  // { until } only: an absolute deadline, never a credential.
  const cooldowns = store("space-cooldowns", (COOLDOWN_MAX + 60) * 1000);
  const cooling = new Map(); // "actor authority" -> until (ms)
  const inFlight = new Map(); // "actor space" -> pending read admission

  // Membership changes are made with the room authority's owner grant, and
  // only by that authority.
  async function owned(actor, roomUri) {
    const room = parseRoom(roomUri);
    if (room.authority !== actor)
      throw new RoomError("NotOwner", "Only the room's owner can do that.");
    return { room, session: await grant("owner", actor) };
  }

  async function grant(purpose, actor) {
    let session;
    try {
      session = await grants.restore(purpose, actor);
    } catch (error) {
      console.warn(JSON.stringify(grantFailure(purpose, error)));
      session = undefined;
    }
    if (!session || session.did !== actor)
      throw new RoomError(
        purpose === "owner" ? "OwnerGrantRequired" : "GrantRequired",
        purpose === "owner"
          ? "Allow room setup for this account first."
          : "Connect to chat first.",
      );
    return session;
  }

  async function remember(actor, uri) {
    const rooms = (await known.get(actor)) ?? [];
    if (!rooms.includes(uri)) {
      check();
      await known.set(actor, [...rooms, uri]);
    }
  }

  function slowDown(until) {
    const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    const error = new RoomError(
      "RateLimited",
      "Your account's server is limiting room access right now.",
    );
    error.retryAfter = seconds;
    return error;
  }

  async function cooldownUntil(key) {
    let until = cooling.get(key);
    if (until === undefined) {
      until = (
        await Promise.resolve()
          .then(() => cooldowns.get(key))
          .catch(() => undefined)
      )?.until;
      // A concurrent admission may have raised the deadline during the read.
      until = Math.max(
        cooling.get(key) ?? 0,
        Number.isFinite(until) ? until : 0,
      );
      if (until > Date.now()) cooling.set(key, until);
    }
    if (until > Date.now()) return until;
    cooling.delete(key);
  }

  // Reads share an admission already in flight for the same actor and room;
  // nothing is kept once it settles. Writes always admit afresh.
  async function admit(actor, roomUri, { share = false } = {}) {
    const room = parseRoom(roomUri);
    if (!share) return admitFresh(actor, room);
    const key = actor + " " + room.uri;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = admitFresh(actor, room).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return pending;
  }

  async function admitFresh(actor, room) {
    const session = await grant("participant", actor);
    const participant = actor + " pds";
    const authority = actor + " " + room.authority;
    const waiting = Math.max(
      (await cooldownUntil(participant)) ?? 0,
      (await cooldownUntil(authority)) ?? 0,
      // Either deadline can advance while the lookups are pending.
      cooling.get(participant) ?? 0,
      cooling.get(authority) ?? 0,
    );
    if (waiting > Date.now()) throw slowDown(waiting);
    let credential;
    try {
      const registration = notify(room.uri);
      credential = await spaces
        .authorize(session, room.uri, room.authority, registration)
        .catch((error) => {
          // The endpoint didn't confirm: still admit, without push.
          if (!registration || error?.error !== "RegistrationNotConfirmed")
            throw error;
          console.warn(JSON.stringify({ event: "notify_not_confirmed" }));
          return spaces.authorize(session, room.uri, room.authority);
        });
    } catch (error) {
      console.warn(JSON.stringify(admitFailure(error)));
      const key = cooldownKey(error, actor, room.authority);
      if (key) {
        // Concurrent 429s never shorten the deadline: the longest wins, here
        // and in the store (one atomic max in the Durable Object).
        let until = Math.max(
          cooling.get(key) ?? 0,
          Date.now() + cooldownSeconds(error.retryAfter) * 1000,
        );
        const stored = await Promise.resolve()
          .then(() => {
            check();
            return cooldowns.raise(key, { until });
          })
          .catch(() => undefined);
        // Store replies can arrive out of order, including failures.
        until = Math.max(
          until,
          cooling.get(key) ?? 0,
          Number.isFinite(stored?.until) ? stored.until : 0,
        );
        cooling.set(key, until);
        throw slowDown(until);
      }
      if (limitedBy(error))
        throw new RoomError(
          "Unavailable",
          "Your account's server is busy. Try again shortly.",
          { cause: error },
        );
      // The grant is kept either way: reconnecting replaces it.
      if (needsReconnect(error))
        throw new RoomError(
          "ReconnectRequired",
          "Your chat connection stopped working. Reconnect to chat.",
          { cause: error },
        );
      throw new RoomError(
        "NotMember",
        "This account is not a member of the room.",
        { cause: error },
      );
    }
    return { room, session, credential };
  }

  async function writers(credential) {
    try {
      return (await spaces.listWriters(credential)).filter(
        (repo) => repo.$type === "com.atproto.space.defs#repoWrite",
      );
    } catch (error) {
      throw failed(error);
    }
  }

  async function allMessages(credential, repo) {
    const records = await paginate(async (cursor) => {
      const page = await spaces.listRecords(credential, repo, MESSAGE, {
        cursor,
        limit: 100,
      });
      return { items: page.records, cursor: page.cursor };
    });
    return records.map((record) => message(repo, record));
  }

  async function details(credential, room) {
    try {
      const page = await spaces.listRecords(credential, room.authority, ROOM);
      const self = page.records.find((record) => record.rkey === "self");
      return { name: self?.value?.name, createdAt: self?.value?.createdAt };
    } catch {
      return {};
    }
  }

  // Everything written to one repo since `since`. A cursor with too much after
  // it can never catch up, so say so instead of failing the same way forever.
  async function operations(credential, repo, since) {
    try {
      return await paginate(async (cursor) => {
        const page = await spaces.listRepoOps(credential, repo, {
          since,
          cursor,
        });
        return { items: page.ops, cursor: page.cursor };
      });
    } catch (error) {
      if (["TooManyItems", "TooManyPages"].includes(error?.error))
        throw new RoomError(
          "StartAgain",
          "Too much changed to catch up. Load the room's history again.",
          { cause: error },
        );
      throw error;
    }
  }

  return {
    // For reactions.js: a fresh membership check, and what it lets the actor
    // read. The participant session itself stays here.
    async enter(actor, roomUri, options) {
      const { room, credential } = await admit(actor, roomUri, options);
      return { room, credential, repos: await writers(credential) };
    },
    async checkEventMember(actor, room) {
      await admit(actor, room);
    },
    forIris(id) {
      return createRooms({
        spaces,
        store,
        resolve,
        notify,
        changed,
        grants: {
          async restore(purpose, actor) {
            if (purpose !== "participant") throw new RoomError("NotMember");
            return grants.restore(id, actor);
          },
        },
      });
    },
    // An invitation names one DID. Only that account, signed in here (or an
    // agent connected as it), can accept; the token alone is not enough.
    async invite(actor, roomUri, invitee) {
      const { room } = await owned(actor, roomUri);
      const found = await resolve(invitee).catch(() => undefined);
      if (!found?.did)
        throw new RoomError("UnknownAccount", "No account with that handle.");
      const id = randomBytes(16).toString("hex");
      await invites.set(id, { room: room.uri, did: found.did, by: actor });
      const mine = (await inbox.get(found.did)) ?? [];
      await inbox.set(found.did, [...mine.filter((i) => i !== id), id]);
      changed(room.uri, { change: "invited", did: found.did, invite: id });
      return {
        invite: id,
        room: room.uri,
        did: found.did,
        handle: found.handle,
      };
    },

    async invitations(actor) {
      const out = [];
      for (const id of (await inbox.get(actor)) ?? []) {
        const invite = await invites.get(id);
        if (invite?.did !== actor) continue;
        const room = currentRoom(invite.room);
        if (room) out.push({ invite: id, room, by: invite.by });
      }
      return out;
    },

    async accept(actor, id) {
      const invite = typeof id === "string" ? await invites.get(id) : undefined;
      const room = invite && currentRoom(invite.room);
      if (!room)
        throw new RoomError(
          "InviteNotFound",
          "That invitation expired or was used.",
        );
      if (invite.did !== actor)
        throw new RoomError(
          "WrongAccount",
          "This invitation is for another account.",
        );
      if (!(await invites.take(id)))
        throw new RoomError(
          "InviteNotFound",
          "That invitation expired or was used.",
        );
      let owner;
      try {
        owner = await grant("owner", invite.by);
        await spaces.putMembers(owner, room, [
          { did: actor, read: true, write: true },
        ]);
      } catch (error) {
        await invites.set(id, invite);
        throw error instanceof RoomError ? error : failed(error);
      }
      await inbox.set(
        actor,
        ((await inbox.get(actor)) ?? []).filter((i) => i !== id),
      );
      await remember(actor, room);
      changed(room, { change: "accepted", did: actor, invite: id });
      return { room };
    },

    async members(actor, roomUri) {
      const { room, session } = await owned(actor, roomUri);
      let out;
      try {
        out = (
          await paginate(async (cursor) => {
            const page = await spaces.listMembers(session, room.uri, cursor);
            return { items: page.members, cursor: page.cursor };
          })
        ).map((m) => m.did);
      } catch (error) {
        throw failed(error);
      }
      return { room: room.uri, members: out };
    },

    // Takes effect on the member's next request: admit() asks the authority
    // for a fresh credential every time, and it refuses non-members.
    async remove(actor, roomUri, did) {
      const { room, session } = await owned(actor, roomUri);
      if (!isValidDid(String(did ?? "")))
        throw new RoomError("UnknownAccount", "Remove members by DID.");
      try {
        await spaces.removeMembers(session, room.uri, [did]);
      } catch (error) {
        throw failed(error);
      }
      changed(room.uri, { change: "removed", did });
      return { room: room.uri, removed: did };
    },

    async create(actor, { name }) {
      if (typeof name !== "string" || !name.trim() || [...name].length > 100)
        throw new RoomError("InvalidName", "Room names are 1–100 characters.");
      // Both grants first: without the chat grant the new room couldn't
      // be opened here.
      await grant("participant", actor);
      const session = await grant("owner", actor);
      const skey = randomBytes(10).toString("hex");
      const createdAt = new Date().toISOString();
      let uri;
      try {
        uri = await spaces.createSpace(session, skey);
        await spaces.putRecord(session, uri, ROOM, "self", {
          $type: ROOM,
          name: name.trim(),
          createdAt,
        });
      } catch (error) {
        throw rejected(error, "Your PDS didn't create the room");
      }
      await remember(actor, uri);
      return { room: uri, name: name.trim(), createdAt };
    },

    // Rooms this account created or wrote in (listSpaces), plus rooms it
    // opened here by URI. Listing grants nothing; opening re-checks access.
    async list(actor) {
      const session = await grant("participant", actor);
      const uris = new Set(
        ((await known.get(actor)) ?? []).map(currentRoom).filter(Boolean),
      );
      try {
        const entries = await paginate(async (cursor) => {
          const page = await spaces.listSpaces(session, cursor);
          return { items: page.spaces, cursor: page.cursor };
        });
        for (const entry of entries) {
          const uri = currentRoom(entry.space);
          if (uri) uris.add(uri);
        }
      } catch (error) {
        if (error instanceof RoomError) throw error;
      }
      return [...uris].sort();
    },

    // Known URIs can outlive membership. Never return them unverified
    // to an owner-approved participant.
    async listAdmitted(actor) {
      const result = [];
      for (const uri of await this.list(actor)) {
        check();
        try {
          await admit(actor, uri);
          result.push(uri);
        } catch (error) {
          if (error.code !== "NotMember") throw error;
        }
      }
      check();
      return result;
    },

    async open(actor, roomUri) {
      const { room, credential } = await admit(actor, roomUri, {
        share: true,
      });
      await remember(actor, room.uri);
      return {
        room: room.uri,
        authority: room.authority,
        ...(await details(credential, room)),
      };
    },

    async send(actor, roomUri, { messageId, text }) {
      if (!MESSAGE_ID.test(String(messageId ?? "")))
        throw new RoomError("InvalidMessageId", "Use 1–64 a-z or 0-9.");
      if (
        typeof text !== "string" ||
        !text.length ||
        [...new Intl.Segmenter().segment(text)].length > 4096
      )
        throw new RoomError("InvalidText", "Message text is 1–4096 chars.");
      const { room, session } = await admit(actor, roomUri);
      const record = {
        $type: MESSAGE,
        text,
        createdAt: new Date().toISOString(),
      };
      try {
        const { cid } = await spaces.createRecord(
          session,
          room.uri,
          MESSAGE,
          messageId,
          record,
        );
        changed(room.uri, { change: "message", did: actor });
        return { messageId, authorDid: actor, cid };
      } catch (error) {
        if (error.error !== "RecordAlreadyExists") throw failed(error);
      }
      // A retry: the same ID with the same text is the same message.
      let existing;
      try {
        existing = await spaces.getOwnRecord(
          session,
          room.uri,
          MESSAGE,
          messageId,
        );
      } catch (error) {
        throw failed(error);
      }
      if (existing.value?.text !== text)
        throw new RoomError(
          "IdempotencyConflict",
          "This message ID is already used with different text.",
        );
      return { messageId, authorDid: actor, cid: existing.cid };
    },

    // History merged across every writer the room's authority admits.
    //  - no cursor: everything, ordered by createdAt.
    //  - cursor: "" reads everything and returns resumeCursor; passing
    //    resumeCursor back returns only messages committed since.
    //    If too much was, the error is StartAgain.
    //  - pageCursor: "" starts a bounded scan; nextCursor continues it.
    //  - reactions: with a resumeCursor, also return reactions added and
    //    removed since. Only the website's stream asks; agents never see them.
    async history(
      actor,
      roomUri,
      { cursor, pageCursor, identifiersOnly, reactions } = {},
    ) {
      const { room, credential } = await admit(actor, roomUri, {
        share: true,
      });
      const repos = await writers(credential);
      try {
        if (typeof pageCursor === "string") {
          const positions = pageCursor
            ? decode(pageCursor, room.uri).positions
            : undefined;
          const messages = [];
          const next = {};
          for (const { repo } of repos) {
            if (positions && !(repo in positions)) continue;
            const page = await spaces.listRecords(credential, repo, MESSAGE, {
              cursor: positions?.[repo],
              limit: PAGE_SIZE,
            });
            messages.push(...page.records.map((r) => message(repo, r)));
            if (page.cursor && page.records.length === PAGE_SIZE)
              next[repo] = page.cursor;
          }
          return {
            room: room.uri,
            messages: messages.sort(order),
            ...(Object.keys(next).length && {
              nextCursor: encode({ v: 1, space: room.uri, positions: next }),
            }),
          };
        }

        if (typeof cursor === "string" && cursor) {
          const { revs } = decode(cursor, room.uri);
          const messages = [];
          const changes = new Map(); // only the last state of each reaction
          const now = {};
          for (const { repo, repoRev } of repos) {
            now[repo] = repoRev;
            // A newly visible writer has no safe lower bound. Start at
            // this revision rather than replaying its entire history.
            if (
              identifiersOnly &&
              (typeof revs[repo] !== "string" || !revs[repo])
            )
              continue;
            if (revs[repo] === repoRev) continue;
            const ops = await operations(credential, repo, revs[repo]);
            for (const op of ops) {
              // Gone, replaced by a later operation, or not to be trusted:
              // all "removed" unless a later one says otherwise.
              if (reactions && op.collection === REACTION) {
                changes.set(
                  repo + "/" + op.rkey,
                  readReaction(room.uri, repo, op) ?? {
                    by: repo,
                    key: op.rkey,
                    removed: true,
                  },
                );
              } else if (op.collection === MESSAGE && op.value && !op.prev)
                messages.push({
                  ...(identifiersOnly
                    ? { authorDid: repo, messageId: op.rkey, cid: op.cid }
                    : message(repo, op)),
                  committedRev: op.rev,
                });
            }
          }
          messages.sort(
            (a, b) =>
              a.committedRev.localeCompare(b.committedRev) || order(a, b),
          );
          return {
            room: room.uri,
            messages: messages.map(({ committedRev, ...m }) => m),
            ...(changes.size && { reactions: [...changes.values()] }),
            historyStatus: messages.length ? "messages" : "caught_up",
            resumeCursor: encode({ v: 1, space: room.uri, revs: now }),
          };
        }

        const messages = [];
        const revs = {};
        for (const { repo, repoRev } of repos) {
          revs[repo] = repoRev;
          if (!identifiersOnly)
            messages.push(...(await allMessages(credential, repo)));
        }
        messages.sort(order);
        return {
          room: room.uri,
          messages,
          ...(typeof cursor === "string" && {
            historyStatus: messages.length ? "messages" : "empty_room",
            resumeCursor: encode({ v: 1, space: room.uri, revs }),
          }),
        };
      } catch (error) {
        if (error instanceof RoomError) throw error;
        throw failed(error);
      }
    },
  };
}
