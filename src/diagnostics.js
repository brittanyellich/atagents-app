// Operational log lines built only from fixed, allowlisted values. Nothing
// that came from a request, an issuer or a PDS is logged as-is: no messages,
// stacks, URLs, query values, tokens, DIDs or room URIs.

const OAUTH_ERRORS = new Set([
  "invalid_request",
  "unauthorized_client",
  "access_denied",
  "unsupported_response_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
  "invalid_client",
  "invalid_grant",
  "login_required",
  "consent_required",
  "interaction_required",
  "account_selection_required",
]);

const XRPC_ERRORS = new Set([
  "AuthRequired",
  "AuthMissing",
  "InvalidToken",
  "ExpiredToken",
  "InvalidDelegationToken",
  "InvalidRequest",
  "Forbidden",
  "AccountNotAuthorized",
  "NotMember",
  "SpaceNotFound",
  "RecordNotFound",
  "MethodNotImplemented",
  "RateLimitExceeded",
  "InternalServerError",
  "UpstreamFailure",
  "NotEnoughResources",
  // DPoP resource-server errors (RFC 9449), as Crate returns them.
  "invalid_token",
  "invalid_dpop_proof",
  "use_dpop_nonce",
]);

const ERROR_NAMES = new Set([
  "TimeoutError",
  "AbortError",
  "TypeError",
  "SyntaxError",
  "OAuthCallbackError",
  "OAuthResponseError",
  "TokenRefreshError",
  "TokenRevokedError",
  "TokenInvalidError",
]);

const OAUTH_ERROR_NAMES = new Set([
  "TokenRefreshError",
  "TokenRevokedError",
  "TokenInvalidError",
]);
const PURPOSES = new Set(["owner", "participant", "reactions"]);

const CALLBACK_REASONS = new Set(["expired", "issuer", "exchange", "scope"]);
export const ADMIT_STEPS = new Set([
  "getDelegationToken",
  "resolveAuthority",
  "authorizeSpaceSync",
]);

const pick = (allowed, value, fallback = "other") =>
  typeof value === "string" && allowed.has(value) ? value : fallback;

const httpStatus = (value) =>
  Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;

export function oauthError(value) {
  return value ? pick(OAUTH_ERRORS, value) : null;
}

export function errorName(error) {
  return pick(ERROR_NAMES, error?.name);
}

export function callbackFailure(error) {
  const reason = pick(CALLBACK_REASONS, error?.reason, "unknown");
  const detail = error?.reason === reason ? (error.detail ?? {}) : {};
  return {
    event: "oauth_callback_failed",
    at: new Date().toISOString(),
    reason,
    issuerError: oauthError(detail.issuerError),
    cause: detail.cause ? pick(ERROR_NAMES, detail.cause) : null,
    missingCount: Number.isInteger(detail.missingCount)
      ? Math.min(Math.max(detail.missingCount, 0), 99)
      : null,
  };
}

export function admitFailure(error) {
  return {
    event: "space_authorize_failed",
    at: new Date().toISOString(),
    step: pick(ADMIT_STEPS, error?.step, "unknown"),
    status: httpStatus(error?.status),
    error: error?.error
      ? pick(XRPC_ERRORS, error.error)
      : pick(ERROR_NAMES, error?.name),
    retryAfter: Number.isInteger(error?.retryAfter)
      ? Math.min(error.retryAfter, 86400)
      : null,
  };
}

// The participant's own token was refused or couldn't be refreshed: only a new
// grant fixes it. Anything else (not a member, timeouts, 5xx) is not this.
export function needsReconnect(error) {
  if (OAUTH_ERROR_NAMES.has(error?.name)) return true;
  return (
    error?.step === "getDelegationToken" &&
    error?.status === 401 &&
    ["invalid_token", "InvalidToken", "ExpiredToken"].includes(error?.error)
  );
}

export function grantFailure(purpose, error) {
  return {
    event: "grant_restore_failed",
    at: new Date().toISOString(),
    purpose: pick(PURPOSES, purpose),
    error: pick(ERROR_NAMES, error?.name),
    oauthError: oauthError(error?.cause?.error ?? error?.error),
    status: httpStatus(error?.cause?.status ?? error?.status),
  };
}
