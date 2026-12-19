import test from "node:test";
import assert from "node:assert/strict";
import { rejectAcl } from "../operator/receipt-acl.mjs";
test("receipt paths must be individually checked and lookup errors fail closed", () => {
  for (const path of ["/config", "/config/account.json", "/outbox", "/queue"]) {
    rejectAcl(path, (command, args) => {
      assert.equal(command, "/usr/bin/find");
      assert.deepEqual(args, [path, "-prune", "-acl", "-print"]);
      return "";
    });
    assert.throws(() => rejectAcl(path, () => path + "\n"));
    assert.throws(() =>
      rejectAcl(path, () => {
        throw Error();
      }),
    );
  }
});
import { verifyReceiver } from "../operator/receipt-acl.mjs";
test("receiver rejects privilege or identity changes on subsequent intake", () => {
  const run =
    (groups = "staff", shell = "UserShell: /usr/bin/false", id = "12345") =>
    (cmd, args) =>
      cmd.endsWith("dscl") ? shell : args[0] === "-Gn" ? groups : id;
  verifyReceiver("samplerecv", 12345, run());
  for (const fake of [
    run("staff admin"),
    run(""),
    run("staff", "UserShell: /bin/sh"),
    run(undefined, undefined, "99999"),
    () => {
      throw Error();
    },
  ])
    assert.throws(() => verifyReceiver("samplerecv", 12345, fake));
});
import { verifyQueueGroup } from "../operator/receipt-acl.mjs";
test("queue membership drift fails before publication", () => {
  const uuid = "11111111-1111-1111-1111-111111111111";
  const cfg = { owner: "example", ownerUid: 12345, gid: 12346 };
  const answers = {
    GeneratedUID: "GeneratedUID: " + uuid,
    UniqueID: "UniqueID: 12345",
    PrimaryGroupID: "PrimaryGroupID: 12346",
    GroupMembership: "GroupMembership: example",
    GroupMembers: "GroupMembers: " + uuid,
    "/Groups/example-refs": "RecordName: example-refs",
    "/Groups": "example-refs PrimaryGroupID = 12346",
    "/Users": "",
  };
  const check = (changes) =>
    verifyQueueGroup(
      cfg,
      (_, args) =>
        ({ ...answers, ...changes })[
          args[1] === "-search" ? args[2] : args.at(-1)
        ],
    );
  check({});
  for (const change of [
    { GroupMembership: "GroupMembership: example sibling" },
    { GroupMembers: "GroupMembers: other" },
    { "/Groups/example-refs": "NestedGroups: other" },
    { "/Groups": "example-refs\nother" },
    { "/Users": "sibling" },
    { PrimaryGroupID: "PrimaryGroupID: 22222" },
  ])
    assert.throws(() => check(change));
});
