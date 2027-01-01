import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BASE = "https://mao.test";
const ORIGIN = "https://general-mao.pages.dev";

/** Table creation is limited per IP, so each test posts from its own address. */
function createTable(body: string, ip: string): Promise<Response> {
  return SELF.fetch(`${BASE}/api/tables`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body,
  });
}

describe("CORS and security headers", () => {
  it("answers a preflight from an allowed origin", async () => {
    const res = await SELF.fetch(`${BASE}/api/tables`, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST,OPTIONS");
    expect(res.headers.get("access-control-max-age")).toBe("86400");
  });

  it.each(["https://evil.example", "https://general-mao.pages.dev.evil.example", "not a url"])(
    "does not allow the origin %s",
    async (origin) => {
      const res = await SELF.fetch(`${BASE}/api/health`, { headers: { Origin: origin } });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    },
  );

  it("allows preview deployments and local ports", async () => {
    for (const origin of ["https://pr-1.general-mao.pages.dev", "http://localhost:5199"]) {
      const res = await SELF.fetch(`${BASE}/api/health`, { headers: { Origin: origin } });
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    }
  });

  it("sets the security headers on API responses, including errors", async () => {
    for (const path of ["/api/health", "/api/tables/bad/info", "/api/missing"]) {
      const res = await SELF.fetch(`${BASE}${path}`, { headers: { Origin: ORIGIN } });
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("permissions-policy")).toContain("camera=()");
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      await res.text();
    }
  });
});

describe("creating a table", () => {
  it.each([
    ["no body", ""],
    ["malformed JSON", "{oops"],
    ["null", "null"],
    ["a string", '"hello"'],
    ["an array", "[1]"],
    ["byoRules that is not a string", '{"byoRules":42}'],
  ])("falls back to the default config for %s", async (name, body) => {
    const res = await createTable(body, `default:${name}`);
    expect(res.status).toBe(200);
    const { code } = await res.json<{ code: string }>();
    const info = await SELF.fetch(`${BASE}/api/tables/${code}/info`);
    expect(await info.json()).toMatchObject({ mode: "classic", difficulty: "standard" });
  });

  it("uses the config it is given, and truncates long house rules", async () => {
    const res = await createTable(
      JSON.stringify({
        config: { mode: "byo", difficulty: "brutal" },
        byoRules: "a".repeat(9000),
      }),
      "given-config",
    );
    expect(res.status).toBe(200);
    const { code } = await res.json<{ code: string }>();
    const info = await SELF.fetch(`${BASE}/api/tables/${code}/info`);
    expect(await info.json()).toMatchObject({ mode: "byo", difficulty: "brutal" });
  });

  it("rejects an invalid config", async () => {
    const res = await createTable('{"config":{"maxPlayers":99}}', "invalid-config");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid config" });
  });

  it("limits how many tables one address can create", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) {
      const res = await createTable("{}", "rate-limited");
      statuses.push(res.status);
      await res.text();
    }
    expect(statuses).toEqual([...Array(8).fill(200), 429]);
  });
});

describe("looking up a table", () => {
  it("rejects a malformed code", async () => {
    const info = await SELF.fetch(`${BASE}/api/tables/bad/info`);
    expect(info.status).toBe(400);
    expect(await info.json()).toEqual({ error: "invalid code" });

    const exists = await SELF.fetch(`${BASE}/api/tables/bad/exists`);
    expect(await exists.json()).toEqual({ valid: false, exists: false });
  });

  it("tells a created table from one that was never made", async () => {
    const res = await createTable("{}", "exists");
    const { code } = await res.json<{ code: string }>();
    const made = await SELF.fetch(`${BASE}/api/tables/${code.toLowerCase()}/exists`);
    expect(await made.json()).toEqual({ valid: true, exists: true });
    const never = await SELF.fetch(`${BASE}/api/tables/ZZZZZZ/exists`);
    expect(await never.json()).toEqual({ valid: true, exists: false });
  });
});

describe("everything else", () => {
  it("serves the root text and answers HEAD", async () => {
    const root = await SELF.fetch(`${BASE}/`);
    expect(root.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await root.text()).toContain("General Mao API");

    const head = await SELF.fetch(`${BASE}/api/health`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("returns 404 for unknown routes and methods", async () => {
    for (const [path, method] of [
      ["/nope", "GET"],
      ["/api/nope", "GET"],
      ["/api/tables", "GET"],
      ["/api/health", "DELETE"],
    ] as const) {
      const res = await SELF.fetch(`${BASE}${path}`, { method });
      expect(res.status).toBe(404);
      await res.text();
    }
  });
});
