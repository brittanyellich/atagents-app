import assert from "node:assert/strict";
import { test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  MemoryBlockstore,
  Repo,
  WriteOpAction,
  getRecords,
} from "@atproto/repo";
import { createSafeFetch } from "@atproto-labs/fetch-node";
import { createAgentIdentity } from "../src/ident.js";

const AGENT = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const PRINCIPAL = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const PDS = "https://pds.example";

async function principalRepo({ endorse = AGENT, agent = AGENT } = {}) {
  const key = await Secp256k1Keypair.create();
  const storage = new MemoryBlockstore();
  const writes = endorse
    ? [
        {
          action: WriteOpAction.Create,
          collection: "link.ident.endorsement",
          rkey: endorse,
          record: { $type: "link.ident.endorsement", agent },
        },
      ]
    : [];
  const repo = await Repo.create(storage, PRINCIPAL, key, writes);
  const chunks = [];
  for await (const chunk of getRecords(storage, repo.cid, [
    { collection: "link.ident.endorsement", rkey: AGENT },
  ]))
    chunks.push(chunk);
  return { key, head: repo.cid.toString(), car: Buffer.concat(chunks) };
}

function setup({
  declare = true,
  repo,
  signer,
  down = false,
  now,
  resolverDown,
}) {
  const calls = [];
  const doc = (did, extra) => ({
    id: did,
    alsoKnownAs: [],
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: PDS,
      },
    ],
    ...extra,
  });
  const clock = () => now?.() ?? Date.now();
  const resolve = async (did) => {
    if (did !== AGENT && resolverDown?.()) throw new Error("resolver offline");
    if (did === AGENT)
      return {
        did,
        handle: "otto.example.com",
        pds: PDS,
        didDoc: doc(did, {
          alsoKnownAs: declare
            ? ["https://ident.link/agent-of/" + PRINCIPAL]
            : [],
        }),
      };
    return {
      did,
      handle: "brittany.example.com",
      pds: PDS,
      didDoc: doc(did, {
        verificationMethod: [
          {
            id: did + "#atproto",
            type: "Multikey",
            controller: did,
            publicKeyMultibase: (signer ?? repo.key).did().slice(8),
          },
        ],
      }),
    };
  };
  // Strict like @atproto-labs/fetch-node's safe fetch.
  const fetch = async (url, init) => {
    if (init?.redirect !== "error" && init?.redirect !== "manual")
      throw new TypeError('Request redirect must be "error" or "manual"');
    calls.push(url.pathname);
    if (typeof down === "function" ? down() : down) throw new Error("offline");
    if (url.pathname.endsWith("getLatestCommit"))
      return Response.json({ cid: repo.head });
    if (url.pathname.endsWith("sync.getRecord")) return new Response(repo.car);
    return new Response("", { status: 404 });
  };
  return {
    identity: createAgentIdentity({ resolve, fetch, now: clock }),
    calls,
  };
}

test("a declared and endorsed agent is confirmed with its principal", async () => {
  const { identity } = setup({ repo: await principalRepo() });
  assert.deepEqual(await identity.agentOf(AGENT), {
    principals: [{ did: PRINCIPAL, handle: "brittany.example.com" }],
  });
});

test("a declaration without an endorsement is not an agent", async () => {
  const { identity } = setup({ repo: await principalRepo({ endorse: null }) });
  assert.equal(await identity.agentOf(AGENT), null);
});

test("an endorsement without a declaration is not an agent", async () => {
  const { identity, calls } = setup({
    declare: false,
    repo: await principalRepo(),
  });
  assert.equal(await identity.agentOf(AGENT), null);
  assert.equal(calls.length, 0);
});

test("a mismatched agent field or a wrong signing key is not an agent", async () => {
  const mismatched = setup({
    repo: await principalRepo({ agent: "did:plc:cccccccccccccccccccccccc" }),
  });
  assert.equal(await mismatched.identity.agentOf(AGENT), null);
  const forged = setup({
    repo: await principalRepo(),
    signer: await Secp256k1Keypair.create(),
  });
  assert.equal(await forged.identity.agentOf(AGENT), null);
});

test("a network failure shows as not an agent and is cached briefly", async () => {
  const { identity, calls } = setup({
    repo: await principalRepo(),
    down: true,
  });
  assert.equal(await identity.agentOf(AGENT), null);
  const before = calls.length;
  assert.equal(await identity.agentOf(AGENT), null);
  assert.equal(calls.length, before);
});

test("a principal PDS outage is retried after a minute, not 15", async () => {
  let t = 1_000_000;
  let offline = true;
  const { identity } = setup({
    repo: await principalRepo(),
    down: () => offline,
    now: () => t,
  });
  assert.equal(await identity.agentOf(AGENT), null);
  offline = false;
  t += 30_000;
  assert.equal(await identity.agentOf(AGENT), null); // still cached
  t += 31_000;
  assert.equal((await identity.agentOf(AGENT))?.principals[0].did, PRINCIPAL);
});

test("a principal resolution outage is also a brief failure", async () => {
  let t = 1_000_000;
  let offline = true;
  const { identity } = setup({
    repo: await principalRepo(),
    resolverDown: () => offline,
    now: () => t,
  });
  assert.equal(await identity.agentOf(AGENT), null);
  offline = false;
  t += 61_000;
  assert.equal((await identity.agentOf(AGENT))?.principals[0].did, PRINCIPAL);
});

// The stub above mirrors this contract; if the library relaxes or changes
// it, this test says so.
test("production's safe fetch refuses a request that may follow redirects", async () => {
  const safe = createSafeFetch({ timeout: 1000 });
  await assert.rejects(safe(new URL("https://pds.example/xrpc/x"), {}), {
    message: /redirect must be "error" or "manual"/,
  });
});

test("profiles and avatars are fetched without following redirects", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([url.pathname, init?.redirect]);
    if (init?.redirect !== "error")
      throw new TypeError('Request redirect must be "error" or "manual"');
    if (url.pathname.endsWith("repo.getRecord"))
      return Response.json({
        value: {
          displayName: "Otto",
          avatar: {
            ref: { $link: "bafyavatar" },
            mimeType: "image/png",
            size: 4,
          },
        },
      });
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { "content-type": "image/png" },
    });
  };
  const identity = createAgentIdentity({
    resolve: async (did) => ({ did, pds: PDS }),
    fetch,
  });
  assert.equal((await identity.profile("did:plc:otto")).displayName, "Otto");
  assert.equal((await identity.avatar("did:plc:otto")).type, "image/png");
  assert.deepEqual(seen, [
    ["/xrpc/com.atproto.repo.getRecord", "error"],
    ["/xrpc/com.atproto.sync.getBlob", "error"],
  ]);
});
