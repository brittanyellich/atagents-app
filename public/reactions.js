// What a room's reactions look like, kept apart from the page so it can be
// tested. A change is a reaction, or { by, key, removed: true }.

// Shown per message for each account. Other apps can write more than this.
export const PER_MESSAGE = 10;

const messageKey = (author, id) => author + "/" + id;

export function reactionModel() {
  const all = new Map(); // account and key -> reaction
  const byMessage = new Map(); // message -> account and key -> reaction

  // Returns the messages whose reactions changed. Applying the same change
  // twice is harmless.
  function apply(changes) {
    const touched = new Set();
    for (const change of changes) {
      const id = change.by + "/" + change.key;
      const old = all.get(id);
      if (old) {
        const key = messageKey(old.author, old.messageId);
        all.delete(id);
        byMessage.get(key).delete(id);
        touched.add(key);
      }
      if (change.removed) continue;
      const key = messageKey(change.author, change.messageId);
      all.set(id, change);
      if (!byMessage.has(key)) byMessage.set(key, new Map());
      byMessage.get(key).set(id, change);
      touched.add(key);
    }
    return touched;
  }

  // One entry per emoji, oldest first: [{ emoji, by: [account] }]. Reactions
  // to another version of the message don't count.
  function on({ author, messageId, cid }) {
    const found = [
      ...(byMessage.get(messageKey(author, messageId))?.values() ?? []),
    ]
      .filter((reaction) => cid && reaction.cid === cid)
      .sort(
        (a, b) =>
          (a.at ?? 0) - (b.at ?? 0) ||
          a.by.localeCompare(b.by) ||
          a.key.localeCompare(b.key),
      );
    const each = new Map();
    const groups = new Map();
    for (const { by, emoji } of found) {
      const count = (each.get(by) ?? 0) + 1;
      if (count > PER_MESSAGE) continue;
      each.set(by, count);
      if (!groups.has(emoji)) groups.set(emoji, { emoji, by: [] });
      groups.get(emoji).by.push(by);
    }
    return [...groups.values()];
  }

  return { apply, on };
}
