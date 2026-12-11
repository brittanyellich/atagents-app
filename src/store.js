import { randomBytes } from "node:crypto";

export const nonce = () => randomBytes(32).toString("base64url");

export function expiringStore(ttl, max = 4096) {
  const entries = new Map();
  const store = {
    set(key, value) {
      for (const [id, entry] of entries) {
        if (entry.expires <= Date.now()) entries.delete(id);
      }
      if (entries.size >= max && !entries.has(key))
        throw new Error("Storage capacity reached.");
      entries.set(key, { value, expires: Date.now() + ttl });
    },
    get(key) {
      const entry = entries.get(key);
      if (!entry) return;
      if (entry.expires > Date.now()) return entry.value;
      entries.delete(key);
    },
    take(key) {
      const value = store.get(key);
      entries.delete(key);
      return value;
    },
    del(key) {
      entries.delete(key);
    },
  };
  return store;
}
