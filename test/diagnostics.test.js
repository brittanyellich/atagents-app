import assert from "node:assert/strict";
import { test } from "node:test";
import {
  admitFailure,
  callbackFailure,
  grantFailure,
  needsReconnect,
} from "../src/diagnostics.js";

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
    "retryAfter",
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

test("only a refused participant token asks for a reconnect", () => {
  const at = (step, status, error) => ({ step, status, error });
  for (const yes of [
    at("getDelegationToken", 401, "invalid_token"),
    at("getDelegationToken", 401, "ExpiredToken"),
    { name: "TokenRefreshError" },
    { name: "TokenInvalidError" },
  ])
    assert.equal(needsReconnect(yes), true, JSON.stringify(yes));
  for (const no of [
    at("authorizeSpaceSync", 403, "AccountNotAuthorized"),
    at("authorizeSpaceSync", 401, "invalid_token"),
    at("getDelegationToken", 403, "invalid_token"),
    at("getDelegationToken", 502, "UpstreamFailure"),
    at("getDelegationToken", 401, "use_dpop_nonce"),
    { name: "TimeoutError", step: "getDelegationToken" },
    undefined,
  ])
    assert.equal(needsReconnect(no), false, JSON.stringify(no));
});

test("grant restore failures log only allowlisted values", () => {
  const line = grantFailure(SECRET, {
    name: "TokenRefreshError",
    message: SECRET,
    cause: { error: "invalid_grant", status: 400, errorDescription: SECRET },
  });
  assert.deepEqual(
    { ...line, at: undefined },
    {
      event: "grant_restore_failed",
      at: undefined,
      purpose: "other",
      error: "TokenRefreshError",
      oauthError: "invalid_grant",
      status: 400,
    },
  );
  assert.ok(
    !JSON.stringify(grantFailure("participant", new Error(SECRET))).includes(
      "SECRET",
    ),
  );
  assert.equal(
    admitFailure({
      step: "getDelegationToken",
      status: 401,
      error: "invalid_dpop_proof",
    }).error,
    "invalid_dpop_proof",
  );
});
