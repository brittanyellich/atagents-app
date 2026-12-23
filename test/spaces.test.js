import assert from "node:assert/strict";
import { test } from "node:test";
import { P256Keypair } from "@atproto/crypto";
import {
  createRecordMacHeaders,
  decapsulate,
  parseMacRequest,
  RECORD_MAC_PROFILE,
} from "@atproto/space";
import { MESSAGE } from "../src/scopes.js";
import { createSpaces } from "../src/spaces.js";

const did = "did:plc:" + "a".repeat(24);
const space = `at:space/${did}/chat.atagents.roomSpace/r`;
const uri = `${space}/${did}/${MESSAGE}/m1`;
const cid = "bafyreiauvbwr7przqdaef3fog7ad7mz5uuuqnonzwonruhmh7jlimarxie";

// A repo host as the protocol has it: a Space credential must ask for a MAC,
// which names the record that was read.
async function read(answer = {}) {
  const kem = await P256Keypair.create();
  const spaces = createSpaces({
    resolve: async () => ({
      did,
      pds: "https://pds.test",
      didDoc: {
        verificationMethod: [
          {
            id: did + "#atproto_kem",
            publicKeyMultibase: kem.did().slice("did:key:".length),
          },
        ],
      },
    }),
    fetch: async (_url, { headers }) => {
      const asked = parseMacRequest(
        headers["accept-signature"],
        RECORD_MAC_PROFILE,
      );
      if (!asked)
        return Response.json({ error: "InvalidSpaceMac" }, { status: 400 });
      const mac = createRecordMacHeaders(answer.uri ?? uri, cid, {
        label: asked.label,
        signatureParams: asked.signatureParams,
        sharedSecret: decapsulate(
          answer.key ? await P256Keypair.create() : kem,
          asked.keyShare,
        ),
      });
      return Response.json(
        {
          uri: answer.uri ?? uri,
          cid: answer.cid ?? cid,
          value: { text: "hi" },
        },
        { headers: answer.bare ? {} : mac.headers },
      );
    },
  });
  const credential = {
    token: "t",
    keypair: await P256Keypair.create(),
    space,
    authority: did,
  };
  return spaces.getRecord(credential, did, MESSAGE, "m1");
}

test("reading one record asks for its MAC and checks it", async () => {
  assert.equal((await read()).cid, cid);
  for (const answer of [
    { bare: true },
    { key: true },
    // Consistent, but about another record.
    { uri: uri.replace("m1", "m2") },
    { cid: cid.replace("bafyreia", "bafyreib") },
  ])
    await assert.rejects(read(answer), { name: /Mac/ }, JSON.stringify(answer));
});
