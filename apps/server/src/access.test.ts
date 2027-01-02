import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE, connect, newTable, waitFor } from "./test-client.js";

describe("what the public can reach on a table", () => {
  it("refuses a code that was never created, and says so", async () => {
    for (const code of ["ZZZZZZ", "not-a-code", "spend-counter"]) {
      const c = await connect(code, "p", "Player");
      const first = await waitFor(() => c.messages[0]);
      expect(first).toMatchObject({ t: "error", code: "no_table" });
      expect(c.latestSnapshot()).toBeUndefined();
    }
  });

  it("does not expose the internal routes of a table", async () => {
    const code = await newTable();
    for (const [path, method] of [
      [`/parties/table/${code}/info`, "GET"],
      [`/parties/table/${code}/init`, "POST"],
      ["/parties/table/ZZZZZZ/init", "POST"],
      ["//parties/table/ZZZZZZ/init", "POST"],
      [`/parties/table/${code}`, "GET"],
    ] as const) {
      const res = await SELF.fetch(`${BASE}${path}`, {
        method,
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      await res.text();
      expect(res.status, path).toBe(404);
    }
    const exists = await SELF.fetch(`${BASE}/api/tables/ZZZZZZ/exists`);
    expect(await exists.json()).toEqual({ valid: true, exists: false });
  });
});
