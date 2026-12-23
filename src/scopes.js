export const SPACE_TYPE = "chat.atagents.roomSpace";
export const ROOM = "chat.atagents.room";
export const MESSAGE = "chat.atagents.message";
export const REACTION = "chat.atagents.reaction";

// Browser sign-in proves who the person is and nothing else.
export const SIGN_IN = "atproto";

function space(params) {
  const query = params
    .filter(([, value]) => value != null)
    .map(([key, value]) => key + "=" + value)
    .join("&");
  return "space:" + SPACE_TYPE + (query ? "?" + query : "");
}

// Owner setup: create rooms in the owner's own Spaces, write the room record,
// and manage membership. Requested only when creating a room or inviting.
export const OWNER_SETUP = [
  SIGN_IN,
  space([
    ["authority", "self"],
    ["collection", ROOM],
    ["collection", MESSAGE],
    ["action", "read"],
    ["action", "create"],
    ["action", "update"],
    ["manage", "create"],
    ["manage", "update"],
  ]),
].join(" ");

// Participant: read chat rooms and create messages, nothing else. PDSes only
// accept scopes declared word for word in client metadata, so a portable app
// can't pin a grant to one Space key; current Space membership decides which
// rooms this actually reaches. A human and each agent hold their own grant.
const PARTICIPANT_SPACE = [
  space([
    ["authority", "*"],
    ["action", "read"],
  ]),
  space([
    ["authority", "*"],
    ["collection", MESSAGE],
    ["action", "create"],
  ]),
];
export const PARTICIPANT = [SIGN_IN, ...PARTICIPANT_SPACE].join(" ");

// Reactions: add and take back emoji reactions, nothing else. A grant of its
// own, because the website and every MCP connection of an account share the
// participant grant.
const REACTIONS_SPACE = space([
  ["authority", "*"],
  ["collection", REACTION],
  ["action", "create"],
  ["action", "delete"],
]);
export const REACTIONS = [SIGN_IN, REACTIONS_SPACE].join(" ");

// Every scope the grants above may request, declared exactly as requested.
export const CLIENT_SCOPE = [
  SIGN_IN,
  OWNER_SETUP.split(" ")[1],
  ...PARTICIPANT_SPACE,
].join(" ");
export const CLIENT_SCOPE_WITH_REACTIONS = [CLIENT_SCOPE, REACTIONS_SPACE].join(
  " ",
);

// Issuers normalize what they grant: vlPDS returns `authority=self` as the
// account's DID and reorders parameter values, and an issuer may echo a space
// scope with the implicit `skey=*` spelled out. Compare canonical forms. Only
// an absent skey equals `skey=*`; an explicit key is narrower and stays
// distinct. (crate-projects src/oauth_scopes.rs does the same.)
function canonical(scope, did) {
  const [resource, query] = scope.split("?");
  if (query === undefined) return scope;
  const params = new Map();
  for (const [key, raw] of new URLSearchParams(query)) {
    const value = key === "authority" && raw === "self" && did ? did : raw;
    params.set(key, [...(params.get(key) ?? []), value]);
  }
  if (resource.startsWith("space:") && !params.has("skey"))
    params.set("skey", ["*"]);
  return (
    resource +
    "?" +
    [...params.keys()]
      .sort()
      .map((key) => key + "=" + params.get(key).sort().join(","))
      .join("&")
  );
}

export function missingScopes(granted, required, did) {
  const have = new Set(
    String(granted ?? "")
      .split(/\s+/)
      .map((scope) => canonical(scope, did)),
  );
  return required
    .split(" ")
    .filter((scope) => !have.has(canonical(scope, did)));
}

// Neither missing nor extra: for a grant that must never do more.
export const exactScopes = (granted, required, did) =>
  typeof granted === "string" &&
  !missingScopes(granted, required, did).length &&
  !missingScopes(required, granted, did).length;
