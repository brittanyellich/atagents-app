// In-memory stand-ins for the PDS, used by the browser test in CI. The app,
// its room boundary (src/rooms.js), MCP and UI are the real ones; only the
// network calls to a PDS are replaced. Membership is enforced the way a
// Spaces authority does it: authorize() refuses non-members.
import express from "express";

class SpaceError extends Error {
  constructor(status, error) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

export function fakePds(origin) {
  const accounts = new Map(); // handle -> did
  const sessions = new Map(); // purpose|did -> session
  const requests = new Map();
  const spaces = new Map(); // uri -> { authority, members, repos }
  let rev = 0;
  const nextRev = () => String(++rev).padStart(12, "0");
  let cid = 0;

  const addAccount = (handle) => {
    const did = "did:plc:" + handle.split(".")[0].padEnd(8, "x");
    accounts.set(handle, did);
    return did;
  };
  const handleOf = (did) =>
    [...accounts].find(([, value]) => value === did)?.[0];

  const atproto = {
    clientMetadata: { client_id: origin + "/oauth-client-metadata.json" },
    async resolve(actor) {
      const text = String(actor ?? "").replace(/^@/, "");
      const did = text.startsWith("did:") ? text : accounts.get(text);
      if (!did || !handleOf(did)) return undefined;
      return { did, handle: handleOf(did), pds: origin };
    },
    async authorize(actor, request) {
      const account = await atproto.resolve(actor);
      if (!account) throw new Error("unknown handle");
      const code = "c" + requests.size;
      requests.set(code, { did: account.did, ...request });
      return new URL("/fake-pds/authorize?code=" + code, origin);
    },
    async callback(params, acceptsState) {
      const request = requests.get(params.get("code"));
      requests.delete(params.get("code"));
      if (!request || !(await acceptsState(request.state)))
        throw new Error("expired");
      sessions.set(request.purpose + "|" + request.did, { did: request.did });
      return {
        did: request.did,
        purpose: request.purpose,
        scope: request.scope,
      };
    },
    async restore(purpose, did) {
      const session = sessions.get(purpose + "|" + did);
      if (!session) throw new Error("no session");
      return session;
    },
  };

  function space(uri) {
    const found = spaces.get(uri);
    if (!found) throw new SpaceError(404, "SpaceNotFound");
    return found;
  }
  function repo(s, did) {
    if (!s.repos.has(did)) s.repos.set(did, { records: new Map(), ops: [] });
    return s.repos.get(did);
  }
  function write(s, did, collection, rkey, value, { create }) {
    const r = repo(s, did);
    const key = collection + "/" + rkey;
    if (create && r.records.has(key))
      throw new SpaceError(400, "RecordAlreadyExists");
    const record = { rkey, cid: "bafyfake" + ++cid, value, rev: nextRev() };
    const prev = r.records.get(key)?.cid ?? null;
    r.records.set(key, record);
    r.ops.push({
      collection,
      rkey,
      cid: record.cid,
      value,
      rev: record.rev,
      prev,
    });
    return { cid: record.cid };
  }
  function remove(s, did, collection, rkey) {
    const r = repo(s, did);
    const key = collection + "/" + rkey;
    const prev = r.records.get(key)?.cid;
    if (!prev) return {};
    r.records.delete(key);
    r.ops.push({ collection, rkey, cid: null, prev, rev: nextRev() });
    return {};
  }
  const owner = (session, uri) => {
    const s = space(uri);
    if (s.authority !== session.did) throw new SpaceError(403, "NotAuthorized");
    return s;
  };

  const fakeSpaces = {
    async createSpace(session, skey) {
      const uri = `at:space/${session.did}/chat.atagents.roomSpace/${skey}`;
      spaces.set(uri, {
        authority: session.did,
        members: new Set(),
        repos: new Map(),
      });
      return uri;
    },
    async putRecord(session, uri, collection, rkey, record) {
      return write(owner(session, uri), session.did, collection, rkey, record, {
        create: false,
      });
    },
    // Like a real PDS, an author can stage records in their own repo; only
    // the authority's writer list decides what others read.
    async createRecord(session, uri, collection, rkey, record) {
      return write(space(uri), session.did, collection, rkey, record, {
        create: true,
      });
    },
    async deleteRecord(session, uri, collection, rkey) {
      return remove(space(uri), session.did, collection, rkey);
    },
    async getRecord(credential, did, collection, rkey) {
      const record = repo(space(credential.space), did).records.get(
        collection + "/" + rkey,
      );
      if (!record) throw new SpaceError(404, "RecordNotFound");
      return record;
    },
    async getOwnRecord(session, uri, collection, rkey) {
      const record = repo(space(uri), session.did).records.get(
        collection + "/" + rkey,
      );
      if (!record) throw new SpaceError(404, "RecordNotFound");
      return record;
    },
    async listSpaces(session) {
      return {
        spaces: [...spaces]
          .filter(
            ([, s]) =>
              s.authority === session.did ||
              s.repos.get(session.did)?.ops.length,
          )
          .map(([space]) => ({ space })),
      };
    },
    async putMembers(session, uri, members) {
      for (const m of members) owner(session, uri).members.add(m.did);
    },
    async removeMembers(session, uri, dids) {
      for (const did of dids) owner(session, uri).members.delete(did);
    },
    async listMembers(session, uri) {
      return {
        members: [...owner(session, uri).members].map((did) => ({ did })),
      };
    },
    async authorize(session, uri, authority) {
      // A refused access token, as the PDS answers once a grant stops working.
      if (session.refused)
        throw Object.assign(new SpaceError(401, "invalid_token"), {
          step: "getDelegationToken",
        });
      if (session.limited)
        throw Object.assign(new SpaceError(429, "RateLimitExceeded"), {
          step: "authorizeSpaceSync",
          retryAfter: session.limited,
        });
      const s = space(uri);
      if (s.authority !== authority) throw new SpaceError(404, "SpaceNotFound");
      if (session.did !== authority && !s.members.has(session.did))
        throw new SpaceError(403, "SpaceNotFound");
      return { did: session.did, space: uri, authority };
    },
    async listWriters(credential) {
      const s = space(credential.space);
      return [...s.repos]
        .filter(([did]) => did === s.authority || s.members.has(did))
        .map(([did, r]) => ({
          $type: "com.atproto.space.defs#repoWrite",
          repo: did,
          repoRev: r.ops.at(-1)?.rev ?? "",
        }));
    },
    async listRecords(
      credential,
      did,
      collection,
      { cursor, limit = 100 } = {},
    ) {
      const all = [...repo(space(credential.space), did).records]
        .filter(([key]) => key.startsWith(collection + "/"))
        .map(([, r]) => r)
        .sort((a, b) => (a.rkey < b.rkey ? -1 : 1));
      const from = cursor ? all.findIndex((r) => r.rkey > cursor) : 0;
      const records = from < 0 ? [] : all.slice(from, from + limit);
      return { records, cursor: records.at(-1)?.rkey };
    },
    async listRepoOps(credential, did, { since, cursor } = {}) {
      // More changed than one catch-up may read.
      if (space(credential.space).flooded && since)
        return { ops: Array(6000).fill({ rev: since }), cursor: "more" };
      if (cursor) return { ops: [] };
      const r = repo(space(credential.space), did);
      // As a real PDS: no value once the record has changed since.
      const ops = r.ops
        .filter((op) => !since || op.rev > since)
        .map(({ value, ...op }) =>
          op.cid && r.records.get(op.collection + "/" + op.rkey)?.cid === op.cid
            ? { ...op, value }
            : op,
        );
      return { ops, cursor: ops.at(-1)?.rev };
    },
  };

  // The PDS consent screen, approving immediately.
  const router = express.Router();
  router.get("/fake-pds/authorize", (req, res) =>
    res.redirect(
      303,
      "/oauth/callback?code=" + encodeURIComponent(req.query.code),
    ),
  );

  const grant = (purpose, did) => sessions.get(purpose + "|" + did);
  return { atproto, spaces: fakeSpaces, router, addAccount, grant, space };
}
