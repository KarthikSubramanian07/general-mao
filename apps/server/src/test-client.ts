/** A minimal WebSocket player for the integration tests. */

import { SELF } from "cloudflare:test";
import type { ServerMessage } from "@mao/protocol";

export const BASE = "https://mao.test";

export interface Client {
  ws: WebSocket;
  messages: ServerMessage[];
  raw: string[];
  latestSnapshot(): Extract<ServerMessage, { t: "snapshot" }> | undefined;
  send(msg: unknown): void;
  close(): void;
}

/** Create a table through the API. Creation is limited per IP, so each call uses its own. */
export async function newTable(body: unknown = {}): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/tables`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
    body: JSON.stringify(body),
  });
  const { code } = await res.json<{ code: string }>();
  return code;
}

export async function connect(
  code: string,
  id: string,
  name: string,
  token = "",
  spectate = false,
): Promise<Client> {
  const q = new URLSearchParams({ id, name });
  if (token) q.set("token", token);
  if (spectate) q.set("spectate", "1");
  const res = await SELF.fetch(`${BASE}/parties/table/${code}?${q}`, {
    headers: { Upgrade: "websocket" },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error("no websocket in upgrade response");
  ws.accept();
  const messages: ServerMessage[] = [];
  const raw: string[] = [];
  ws.addEventListener("message", (e: MessageEvent) => {
    const text = typeof e.data === "string" ? e.data : "";
    raw.push(text);
    try {
      messages.push(JSON.parse(text) as ServerMessage);
    } catch {
      /* ignore */
    }
  });
  return {
    ws,
    messages,
    raw,
    latestSnapshot() {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.t === "snapshot") return m;
      }
      return undefined;
    },
    send(msg) {
      ws.send(JSON.stringify(msg));
    },
    close() {
      ws.close();
    },
  };
}

export function welcomeToken(client: Client): string {
  for (const m of client.messages) {
    if (m.t === "welcome" && m.token) return m.token;
  }
  return "";
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v !== undefined) return v;
    await sleep(25);
  }
  throw new Error("waitFor timed out");
}
