import { isValidDid, isValidRecordKey } from "@atproto/syntax";
import { randomBytes } from "node:crypto";
import { MESSAGE, ROOM, SPACE_TYPE } from "./scopes.js";

const MESSAGE_ID = /^[a-z0-9]{1,64}$/;
const PAGE_SIZE = 16;

export class RoomError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

// A room is one private Space: at:space/<owner DID>/chat.atagents.room/<skey>.
// The pre-beta form at://<owner DID>/space/chat.atagents.room/<skey> is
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

// Rooms on Spaces. Every read and send goes through admit():
//  - the caller names one exact room, and only that room is touched;
//  - the actor's own participant grant is used, never another identity's
//    (an agent without a grant is refused, not served with the owner's);
//  - the room's authority must issue this actor a credential for this Space
//    on every request, which fails for anyone not currently a member.
// The OAuth participant grant itself covers every chat.atagents.room Space
// (PDSes can't pin a grant to one key), so this check is the room boundary.
export function createRooms({ grants, spaces, store }) {
  const known = store("rooms-known", 365 * 86400_000);

  async function grant(purpose, actor) {
    let session;
    try {
      session = await grants.restore(purpose, actor);
    } catch {
      session = undefined;
    }
    if (!session || session.did !== actor)
      throw new RoomError(
        purpose === "owner" ? "OwnerGrantRequired" : "GrantRequired",
        purpose === "owner"
          ? "Allow room setup for this account first."
          : "Connect this account to chat before using rooms.",
      );
    return session;
  }

  async function remember(actor, uri) {
    const rooms = (await known.get(actor)) ?? [];
    if (!rooms.includes(uri)) await known.set(actor, [...rooms, uri]);
  }

  async function admit(actor, roomUri) {
    const room = parseRoom(roomUri);
    const session = await grant("participant", actor);
    let credential;
    try {
      credential = await spaces.authorize(session, room.uri, room.authority);
    } catch (error) {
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
    const out = [];
    let cursor;
    do {
      const page = await spaces.listRecords(credential, repo, MESSAGE, {
        cursor,
        limit: 100,
      });
      out.push(...page.records.map((record) => message(repo, record)));
      cursor = page.records.length ? page.cursor : undefined;
    } while (cursor);
    return out;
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

  return {
    async create(actor, { name }) {
      if (typeof name !== "string" || !name.trim() || [...name].length > 100)
        throw new RoomError("InvalidName", "Room names are 1–100 characters.");
      const session = await grant("owner", actor);
      const skey = randomBytes(10).toString("hex");
      const createdAt = new Date().toISOString();
      const uri = await spaces.createSpace(session, skey);
      await spaces.putRecord(session, uri, ROOM, "self", {
        $type: ROOM,
        name: name.trim(),
        createdAt,
      });
      await remember(actor, uri);
      return { room: uri, name: name.trim(), createdAt };
    },

    // Rooms this account created or wrote in (listSpaces), plus rooms it
    // opened here by URI. Listing grants nothing; opening re-checks access.
    async list(actor) {
      const session = await grant("participant", actor);
      const uris = new Set((await known.get(actor)) ?? []);
      let cursor;
      try {
        do {
          const page = await spaces.listSpaces(session, cursor);
          for (const entry of page.spaces) uris.add(parseRoom(entry.space).uri);
          cursor = page.spaces.length ? page.cursor : undefined;
        } while (cursor);
      } catch (error) {
        if (error instanceof RoomError) throw error;
      }
      return [...uris].sort();
    },

    async open(actor, roomUri) {
      const { room, credential } = await admit(actor, roomUri);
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
    //  - pageCursor: "" starts a bounded scan; nextCursor continues it.
    async history(actor, roomUri, { cursor, pageCursor } = {}) {
      const { room, credential } = await admit(actor, roomUri);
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
          const now = {};
          for (const { repo, repoRev } of repos) {
            now[repo] = repoRev;
            if (revs[repo] === repoRev) continue;
            let page;
            let opsCursor;
            do {
              page = await spaces.listRepoOps(credential, repo, {
                since: revs[repo],
                cursor: opsCursor,
              });
              for (const op of page.ops)
                if (op.collection === MESSAGE && op.value && !op.prev)
                  messages.push({
                    ...message(repo, op),
                    committedRev: op.rev,
                  });
              opsCursor = page.ops.length ? page.cursor : undefined;
            } while (opsCursor);
          }
          messages.sort(
            (a, b) =>
              a.committedRev.localeCompare(b.committedRev) || order(a, b),
          );
          return {
            room: room.uri,
            messages: messages.map(({ committedRev, ...m }) => m),
            historyStatus: messages.length ? "messages" : "caught_up",
            resumeCursor: encode({ v: 1, space: room.uri, revs: now }),
          };
        }

        const messages = [];
        const revs = {};
        for (const { repo, repoRev } of repos) {
          revs[repo] = repoRev;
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
