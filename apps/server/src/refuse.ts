import type { ServerMessage } from "@mao/protocol";

const NO_TABLE: ServerMessage = {
  t: "error",
  code: "no_table",
  message: "No table answers to that code.",
};

/** Tell a client its table does not exist. A bare refusal would make it retry forever. */
export function refuseConnection(ws: Pick<WebSocket, "send" | "close">): void {
  ws.send(JSON.stringify(NO_TABLE));
  ws.close(4404, "no such table");
}
