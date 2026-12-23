import { createHash } from "node:crypto";
import { isValidDid, isValidRecordKey } from "@atproto/syntax";
import { MESSAGE, REACTION } from "./scopes.js";

// Exactly one emoji. "One character" isn't enough: joined and tag characters
// can carry hidden text.
const EMOJI = /^\p{RGI_Emoji}$/v;
export const isEmoji = (value) =>
  typeof value === "string" && value.length <= 64 && EMOJI.test(value);

export const messageUri = (room, author, messageId) =>
  [room, author, MESSAGE, messageId].join("/");

// The same reaction always has the same key, so it can't count twice, and
// taking it back needs no lookup.
export const reactionKey = (uri, cid, emoji) =>
  createHash("sha256")
    .update(JSON.stringify([uri, cid, emoji]))
    .digest("base64url");

export function reactionRecord(room, { author, messageId, cid, emoji }) {
  const uri = messageUri(room, author, messageId);
  return {
    rkey: reactionKey(uri, cid, emoji),
    record: {
      $type: REACTION,
      subject: { uri, cid },
      emoji,
      createdAt: new Date().toISOString(),
    },
  };
}

// What a room shows for one stored reaction, or undefined if it can't be
// trusted: any client can write any record to its own account. The website
// also drops a reaction whose message it doesn't have with this exact CID.
export function readReaction(room, by, { rkey, value }) {
  const { subject, emoji, createdAt } = value ?? {};
  if (
    !isEmoji(emoji) ||
    typeof subject?.uri !== "string" ||
    typeof subject.cid !== "string" ||
    rkey !== reactionKey(subject.uri, subject.cid, emoji)
  )
    return undefined;
  // Rebuilding the address checks every part of it, the room included.
  const [author, , messageId] = subject.uri.slice(room.length + 1).split("/");
  if (
    !isValidDid(author) ||
    !isValidRecordKey(messageId ?? "") ||
    subject.uri !== messageUri(room, author, messageId)
  )
    return undefined;
  const at = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  return {
    by,
    key: rkey,
    author,
    messageId,
    cid: subject.cid,
    emoji,
    ...(Number.isFinite(at) && { at }),
  };
}
