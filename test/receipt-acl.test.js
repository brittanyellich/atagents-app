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
