import { createRooms } from "./rooms.js";

// No account-wide grant restore. The authenticated adapter resolves the
// sealed family and returns its participant session only after vlpds authorize.
export function participantDispatch({ pds, agent, spaces, store, changed }) {
  if (typeof pds?.authorize !== "function" || !spaces)
    throw Error("Missing participant adapter");
  return async ({ session, action, input = {}, check, signal }) => {
    if (!["list_rooms", "start", "send", "history"].includes(action))
      throw Error("Invalid participant action");
    check();
    const grant = await pds.authorize({ session, action, agent, signal });
    check();
    if (grant?.did !== agent) throw Error("Participant denied");
    // Separate admission map per invocation. Never share even in-flight
    // credentials across two requests for the same room.
    const guarded = {};
    for (const op of [
      "listSpaces",
      "authorize",
      "listWriters",
      "listRecords",
      "listRepoOps",
      "createRecord",
      "getOwnRecord",
    ]) {
      guarded[op] = async (...args) => {
        check();
        const value = await spaces[op](...args);
        check();
        if (op === "authorize" && !value)
          throw Error("Missing room credential");
        return value;
      };
    }
    const rooms = createRooms({
      grants: {
        restore: (purpose, did) =>
          purpose === "participant" && did === agent ? grant : undefined,
      },
      spaces: guarded,
      store,
      check,
      changed: (...args) => {
        check();
        changed?.(...args);
      },
    });
    switch (action) {
      case "list_rooms":
        return { rooms: await rooms.listAdmitted(agent) };
      case "start":
        return rooms.open(agent, input.room);
      case "history":
        return rooms.history(agent, input.room, {
          cursor: input.cursor,
          pageCursor: input.pageCursor,
        });
      case "send": {
        const { room, messageId, text } = input;
        if (typeof messageId !== "string") throw Error("Invalid message ID");
        return rooms.send(agent, room, { messageId, text });
      }
    }
  };
}
