export const SPACE_TYPE = "chat.atagents.room";
export const ROOM = "chat.atagents.room";
export const MESSAGE = "chat.atagents.message";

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

// Every scope either grant may request, declared exactly as requested.
export const CLIENT_SCOPE = [
  SIGN_IN,
  OWNER_SETUP.split(" ")[1],
  ...PARTICIPANT_SPACE,
].join(" ");

export function missingScopes(granted, required) {
  const have = new Set(String(granted ?? "").split(/\s+/));
  return required.split(" ").filter((scope) => !have.has(scope));
}
