import { grantFailure } from "./diagnostics.js";
import { isValidDid, isValidRecordKey } from "@atproto/syntax";
import { isEmoji, reactionRecord, readReaction } from "./reaction-record.js";
import { RoomError } from "./rooms.js";
import { MESSAGE, REACTION } from "./scopes.js";

// Rolled out in this order, each step including the ones before it:
//  scope - client metadata declares the reaction permission;
//  read  - the website shows reactions;
//  write - the website adds and removes them.
// Anything else is off.
const STAGES = ["scope", "read", "write"];
export function reactionStage(value) {
  const stage = STAGES.indexOf(value);
  return { declared: stage >= 0, read: stage >= 1, write: stage >= 2 };
}

// Reactions one room view loads, and how many members are read at once.
export const MAX_REACTIONS = 2000;
const PURPOSE = "reactions";
const PAGE = 100;
const AT_ONCE = 8;

const failed = (cause) =>
  new RoomError("Unavailable", "The room's PDS did not answer.", { cause });

const grantRequired = () =>
  new RoomError(
    "ReactionGrantRequired",
    "Allow atagents.chat to add and remove your reactions first.",
  );

// For the website only. MCP is never given this object, and it alone uses the
// `reactions` grant, which can create and delete reactions and nothing else.
// Room access is still decided by the participant grant, in rooms.enter().
export function createReactions({
  grants,
  rooms,
  spaces,
  changed = () => {},
  max = MAX_REACTIONS,
}) {
  async function grant(actor) {
    const session = await grants.restore(PURPOSE, actor).catch((error) => {
      console.warn(JSON.stringify(grantFailure(PURPOSE, error)));
    });
    if (session?.did !== actor) throw grantRequired();
    return session;
  }

  return {
    // Every member gets an equal share of the budget first, so one member's
    // flood can't crowd out the others. A member whose server doesn't answer
    // is left out; `complete` says whether anything is missing.
    async list(actor, roomUri) {
      const { room, credential, repos } = await rooms.enter(actor, roomUri, {
        share: true,
      });
      const reactions = [];
      let read = 0;
      let complete = true;
      let open = repos
        .map(({ repo }) => ({ repo }))
        .sort((a, b) => (b.repo === actor) - (a.repo === actor));
      while (open.length && read < max) {
        const limit = Math.min(
          PAGE,
          Math.max(1, Math.floor((max - read) / open.length)),
        );
        const more = [];
        let i = 0;
        for (; i < open.length && read < max; i += AT_ONCE)
          await Promise.all(
            open.slice(i, i + AT_ONCE).map(async ({ repo, cursor }) => {
              let page;
              try {
                page = await spaces.listRecords(credential, repo, REACTION, {
                  cursor,
                  limit,
                });
                if (!Array.isArray(page.records)) throw new Error("BadPage");
              } catch {
                complete = false;
                return;
              }
              if (page.records.length > max - read) complete = false;
              for (const record of page.records.slice(0, max - read)) {
                read++;
                const reaction = readReaction(room.uri, repo, record);
                if (reaction) reactions.push(reaction);
              }
              if (page.cursor && page.cursor !== cursor && page.records.length)
                more.push({ repo, cursor: page.cursor });
            }),
          );
        // Only a server that sent more than it was asked for gets us here.
        if (i < open.length) complete = false;
        open = more;
      }
      if (open.length) complete = false;
      return { room: room.uri, reactions, complete };
    },

    // The browser names a message and an emoji. What is written, where and
    // under which key is worked out here.
    async set(actor, roomUri, { author, messageId, emoji, on }) {
      if (!isEmoji(emoji))
        throw new RoomError("InvalidEmoji", "Pick one emoji.");
      if (
        typeof author !== "string" ||
        !isValidDid(author) ||
        typeof messageId !== "string" ||
        !isValidRecordKey(messageId) ||
        typeof on !== "boolean"
      )
        throw new RoomError("InvalidMessageId", "Unknown message.");
      const session = await grant(actor);
      const { room, credential, repos } = await rooms.enter(actor, roomUri);
      const missing = () =>
        new RoomError("MessageNotFound", "That message isn't in this room.");
      if (!repos.some(({ repo }) => repo === author)) throw missing();
      let cid;
      try {
        ({ cid } = await spaces.getRecord(
          credential,
          author,
          MESSAGE,
          messageId,
        ));
      } catch (error) {
        throw error?.error === "RecordNotFound" ? missing() : failed(error);
      }
      if (typeof cid !== "string") throw failed();
      const { rkey, record } = reactionRecord(room.uri, {
        author,
        messageId,
        cid,
        emoji,
      });
      try {
        if (on)
          await spaces.createRecord(session, room.uri, REACTION, rkey, record);
        else await spaces.deleteRecord(session, room.uri, REACTION, rkey);
      } catch (error) {
        // Already there, or already gone, is what was asked for.
        if (error?.error !== (on ? "RecordAlreadyExists" : "RecordNotFound"))
          throw refused(error);
      }
      changed(room.uri, { change: "message", did: actor });
      return on
        ? readReaction(room.uri, actor, { rkey, value: record })
        : { by: actor, key: rkey, removed: true };
    },
  };
}

function refused(error) {
  if (error?.status === 401 || /^Token\w+Error$/.test(error?.name ?? ""))
    return grantRequired();
  if (error?.status === 429)
    return Object.assign(
      new RoomError(
        "TooManyReactions",
        "Your account's server is limiting reactions. Try again later.",
        { cause: error },
      ),
      { retryAfter: error.retryAfter },
    );
  if (error?.status >= 400 && error.status < 500)
    return new RoomError(
      "PdsRejected",
      "Your account's server refused the reaction.",
      { cause: error },
    );
  return failed(error);
}
