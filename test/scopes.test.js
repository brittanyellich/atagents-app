import assert from "node:assert/strict";
import { test } from "node:test";
import { createIdentity } from "../src/identity.js";
import {
  CLIENT_SCOPE,
  OWNER_SETUP,
  missingScopes,
  PARTICIPANT,
} from "../src/scopes.js";

test("participant scope reads rooms and creates only messages", () => {
  assert.equal(
    PARTICIPANT,
    [
      "atproto",
      "space:chat.atagents.roomSpace?authority=*&action=read",
      "space:chat.atagents.roomSpace?authority=*&collection=chat.atagents.message&action=create",
    ].join(" "),
  );
  assert.doesNotMatch(PARTICIPANT, /manage|update|delete/);
});

test("every requested scope is declared word for word in client metadata", () => {
  const declared = new Set(CLIENT_SCOPE.split(" "));
  for (const scope of [OWNER_SETUP, PARTICIPANT].flatMap((s) => s.split(" ")))
    assert.ok(declared.has(scope), scope);
});

test("owner setup is limited to the owner's own chat Spaces", () => {
  assert.match(OWNER_SETUP, /authority=self/);
  assert.match(OWNER_SETUP, /manage=create&manage=update$/);
  assert.doesNotMatch(OWNER_SETUP, /delete|\*/);
  assert.match(CLIENT_SCOPE, /^atproto space:chat\.atagents\.roomSpace\?/);
});

test("missingScopes lists what the issuer did not grant", () => {
  assert.deepEqual(missingScopes(PARTICIPANT, PARTICIPANT), []);
  assert.equal(missingScopes("atproto", PARTICIPANT).length, 2);
  assert.equal(missingScopes(undefined, "atproto").length, 1);
});

test("missingScopes accepts the issuer's normalized owner grant", () => {
  const did = "did:plc:owner";
  const granted =
    "atproto space:chat.atagents.roomSpace?authority=did:plc:owner&collection=chat.atagents.message&collection=chat.atagents.room&action=read&action=create&action=update&manage=create&manage=update";
  assert.deepEqual(missingScopes(granted, OWNER_SETUP, did), []);
  assert.equal(missingScopes(granted, OWNER_SETUP, "did:plc:other").length, 1);
  assert.equal(
    missingScopes(granted.replace("&manage=update", ""), OWNER_SETUP, did)
      .length,
    1,
  );
});

function resolver({ handles = {}, docs = {} }) {
  return {
    handle: { resolve: async (h) => handles[h] },
    did: { resolve: async (d) => docs[d] },
  };
}
const doc = (did, handle, pds = "https://pds.test") => ({
  id: did,
  alsoKnownAs: handle ? ["at://" + handle] : [],
  service: [
    {
      id: "#atproto_pds",
      type: "AtprotoPersonalDataServer",
      serviceEndpoint: pds,
    },
  ],
});

test("identity resolves handle to DID and PDS bidirectionally", async () => {
  const resolve = withoutDoc(
    createIdentity(
      resolver({
        handles: { "alice.test": "did:plc:a", "liar.test": "did:plc:a" },
        docs: { "did:plc:a": doc("did:plc:a", "alice.test") },
      }),
    ),
  );
  assert.deepEqual(await resolve("@Alice.Test"), {
    did: "did:plc:a",
    handle: "alice.test",
    pds: "https://pds.test",
  });
  assert.deepEqual(await resolve("did:plc:a"), {
    did: "did:plc:a",
    handle: "alice.test",
    pds: "https://pds.test",
  });
  assert.equal(await resolve("liar.test"), undefined);
  assert.equal(await resolve("not a handle"), undefined);
});

test("identity drops an unverified handle and needs a PDS", async () => {
  const resolve = withoutDoc(
    createIdentity(
      resolver({
        docs: {
          "did:plc:b": doc("did:plc:b", "claims.test"),
          "did:plc:c": { id: "did:plc:c", service: [] },
        },
      }),
    ),
  );
  assert.deepEqual(await resolve("did:plc:b"), {
    did: "did:plc:b",
    handle: undefined,
    pds: "https://pds.test",
  });
  assert.equal(await resolve("did:plc:c"), undefined);
});

function withoutDoc(resolve) {
  return async (actor) => {
    const found = await resolve(actor);
    if (found) delete found.didDoc;
    return found;
  };
}

test("missingScopes treats an absent skey as skey=* and nothing narrower", () => {
  const echoed = PARTICIPANT.split(" ")
    .map((s) => (s.startsWith("space:") ? s.replace("?", "?skey=*&") : s))
    .join(" ");
  assert.deepEqual(missingScopes(echoed, PARTICIPANT), []);
  const narrow = PARTICIPANT.split(" ")
    .map((s) => (s.startsWith("space:") ? s.replace("?", "?skey=abc&") : s))
    .join(" ");
  assert.equal(missingScopes(narrow, PARTICIPANT).length, 2);
  const noCreate = PARTICIPANT.split(" ").slice(0, 2).join(" ");
  assert.equal(missingScopes(noCreate, PARTICIPANT).length, 1);
  assert.equal(
    missingScopes(
      echoed.replace("action=read", "action=read_self"),
      PARTICIPANT,
    ).length,
    1,
  );
});
