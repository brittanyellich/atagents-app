import { isValidDid, isValidRecordKey } from "@atproto/syntax";
import { MESSAGE, SPACE_TYPE } from "./scopes.js";

const MESSAGE_ID = /^[a-z0-9]{1,64}$/;

export class RoomError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

// A room is one private Space: at://<owner DID>/space/chat.atagents.room/<skey>.
export function parseRoom(uri) {
  const match = /^at:\/\/([^/]+)\/space\/([^/]+)\/([^/]+)$/.exec(
    String(uri ?? ""),
  );
  if (
    !match ||
    !isValidDid(match[1]) ||
    match[2] !== SPACE_TYPE ||
    !isValidRecordKey(match[3])
  )
    throw new RoomError("InvalidRoom", "Not a chat room Space URI.");
  return { uri: match[0], authority: match[1], skey: match[3] };
}

// Every room read and send goes through here. The OAuth participant grant
// covers every chat.atagents.room Space (PDSes can't pin a grant to one key),
// so the room boundary is enforced per request instead:
//  - the caller names one exact room, and only that room is touched;
//  - the actor's own participant grant is used, never another identity's
//    (an agent without a grant is refused, not served with the owner's);
//  - the room's authority must issue this actor a credential for this Space
//    on every request, which fails for anyone not currently a member.
export function createRooms({ grants, spaces }) {
  async function admit(actor, roomUri) {
    const room = parseRoom(roomUri);
    let session;
    try {
      session = await grants.restore("participant", actor);
    } catch {
      session = undefined;
    }
    if (!session || session.did !== actor)
      throw new RoomError(
        "GrantRequired",
        "Connect this account to chat before using rooms.",
      );
    let credential;
    try {
      credential = await spaces.authorize(session, room.uri);
    } catch (error) {
      throw new RoomError(
        "NotMember",
        "This account is not a member of the room.",
        { cause: error },
      );
    }
    return { room, session, credential };
  }

  return {
    async history(actor, roomUri, { cursor } = {}) {
      const { room, credential } = await admit(actor, roomUri);
      return spaces.listMessages(credential, room.uri, { cursor });
    },
    async send(actor, roomUri, { messageId, text }) {
      if (!MESSAGE_ID.test(String(messageId ?? "")))
        throw new RoomError("InvalidMessageId", "Use 1–64 a-z or 0-9.");
      if (typeof text !== "string" || !text.length || text.length > 4096)
        throw new RoomError("InvalidText", "Message text is 1–4096 chars.");
      const { room, session } = await admit(actor, roomUri);
      return spaces.createMessage(session, room.uri, {
        collection: MESSAGE,
        rkey: messageId,
        record: {
          $type: MESSAGE,
          text,
          createdAt: new Date().toISOString(),
        },
      });
    },
  };
}
