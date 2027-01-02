import { PartySocket } from "partysocket";
import { WS_HOST } from "./config.js";
import { getName, getPlayerId, getTableToken } from "./identity.js";

/**
 * The query is a function because the socket reconnects by itself: a first-time
 * player has no seat token when the page opens, only after the first welcome, and
 * a reconnect without it would be seated as a spectator.
 */
export function openTableSocket(code: string, spectate: boolean): PartySocket {
  return new PartySocket({
    host: WS_HOST,
    party: "table",
    room: code,
    query: () => ({
      id: getPlayerId(),
      name: getName(),
      token: getTableToken(code),
      spectate: spectate ? "1" : "0",
    }),
  });
}
