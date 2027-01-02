import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setName, setTableToken } from "./identity.js";
import { openTableSocket } from "./table-socket.js";

const sockets: FakeWebSocket[] = [];

class FakeWebSocket extends EventTarget {
  readyState = 0;
  constructor(readonly url: string) {
    super();
    sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  drop() {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "" }));
  }
  send() {}
  close() {}
}

beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => items.set(k, v),
    removeItem: (k: string) => items.delete(k),
  });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reconnects with the seat token and name saved after the page opened", async () => {
  const socket = openTableSocket("ABCDEF", false);
  await vi.advanceTimersByTimeAsync(100);
  const first = sockets[0] as FakeWebSocket;
  expect(new URL(first.url).searchParams.get("token")).toBe("");

  first.open();
  setTableToken("ABCDEF", "seat-secret");
  setName("Ada");
  first.drop();
  await vi.advanceTimersByTimeAsync(60_000);

  const query = new URL((sockets[1] as FakeWebSocket).url).searchParams;
  expect(query.get("token")).toBe("seat-secret");
  expect(query.get("name")).toBe("Ada");
  socket.close();
});
