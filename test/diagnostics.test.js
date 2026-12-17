import assert from "node:assert/strict";
import { test } from "node:test";
import { admitFailure, callbackFailure } from "../src/diagnostics.js";

const SECRET =
  "eyJhbGciOiJFUzI1NiJ9.SECRET did:plc:secretowner at:space/did:plc:secretowner/chat.atagents.room/k https://pds.secret/xrpc?token=SECRET";

test("admission failures log only the step, status and a known error", () => {
  const line = admitFailure(
    Object.assign(new Error(SECRET), {
      step: "authorizeSpaceSync",
      status: 403,
      error: "AccountNotAuthorized",
      body: SECRET,
    }),
  );
  assert.deepEqual(Object.keys(line), [
    "event",
    "at",
    "step",
    "status",
    "error",
  ]);
  assert.equal(line.step, "authorizeSpaceSync");
  assert.equal(line.status, 403);
  assert.equal(line.error, "AccountNotAuthorized");
});

test("unknown or hostile admission values fall back", () => {
  for (const error of [
    Object.assign(new Error(SECRET), {
      step: SECRET,
      status: SECRET,
      error: SECRET,
    }),
    Object.assign(new Error(SECRET), { status: 7000, name: SECRET }),
    { step: "getDelegationToken", status: 401.5, error: "InvalidToken" },
    undefined,
  ]) {
    const line = admitFailure(error);
    assert.ok(!JSON.stringify(line).includes("SECRET"));
    assert.ok(!JSON.stringify(line).includes("did:"));
    assert.ok(["unknown", "getDelegationToken"].includes(line.step));
    assert.equal(line.status, null);
  }
  assert.equal(
    admitFailure({ name: "TimeoutError", step: "resolveAuthority" }).error,
    "TimeoutError",
  );
});

test("callback failures keep only allowlisted OAuth values", () => {
  const ok = callbackFailure({
    reason: "issuer",
    detail: { issuerError: "invalid_scope", granted: SECRET },
  });
  assert.equal(ok.issuerError, "invalid_scope");
  assert.ok(!JSON.stringify(ok).includes("SECRET"));
  assert.equal(
    callbackFailure({ reason: "scope", detail: { missingCount: 2 } })
      .missingCount,
    2,
  );
  assert.equal(
    callbackFailure({ reason: "scope", detail: { missingCount: SECRET } })
      .missingCount,
    null,
  );
});
