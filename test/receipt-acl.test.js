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
