import { randomBytes } from "node:crypto";

// The OAuthState Durable Object refuses entries that expire more than 101
// days out, so no store may ask for longer. The in-memory store enforces the
// same limit so tests catch an over-long TTL before production does.
export const MAX_TTL = 100 * 86400_000;

export function assertTtl(ttl) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_TTL)
    throw new RangeError("Store TTLs must be between 1 ms and 100 days.");
}

export const nonce = () => randomBytes(32).toString("base64url");

export function expiringStore(ttl, max = 4096) {
  assertTtl(ttl);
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
    // No await between checking the family and committing both lookups.
    rotate(key, expected, next, rows) {
      const family = store.get(key);
      if (!family || (family.current ?? null) !== expected) return false;
      try {
        for (const [target, id, value] of rows) target.set(id, value);
        store.set(key, next);
        return true;
      } catch (error) {
        for (const [target, id] of rows) target.del(id);
        throw error;
      }
    },
    compare(key, expected, next) {
      if (!expected || store.get(key) !== expected) return false;
      if (next === null) store.del(key);
      else store.set(key, next);
      return true;
    },
    take(key) {
      const value = store.get(key);
      entries.delete(key);
      return value;
    },
    del(key) {
      entries.delete(key);
    },
    // Keep whichever { until } is later; returns the kept value.
    raise(key, value) {
      const current = store.get(key);
      if (!(current?.until >= value.until)) store.set(key, value);
      return store.get(key);
    },
  };
  return store;
}
