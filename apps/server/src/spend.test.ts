import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "./env.js";
import { dailyLimit, SPEND_COUNTER } from "./spend.js";
import { connect, newTable, sleep, waitFor, welcomeToken } from "./test-client.js";

const table = (env as Env).Table;

describe("the daily cap on paid requests", () => {
  it("holds when many tables ask at once, and starts over the next day", async () => {
    const counter = table.get(table.idFromName(SPEND_COUNTER));
    const limit = dailyLimit({}, "generation");
    const ask = () =>
      Promise.all(Array.from({ length: limit * 3 }, () => counter.takePaidCall("generation")));

    expect((await ask()).filter(Boolean)).toHaveLength(limit);
    expect(await counter.takePaidCall("judgment")).toBe(true);

    await runInDurableObject(counter, async (_table, state) => {
      const used = await state.storage.get<object>("paid-calls");
      await state.storage.put("paid-calls", { ...used, day: "2000-01-01" });
    });
    expect((await ask()).filter(Boolean)).toHaveLength(limit);
  });

  it("reads the limit from the environment and fails closed on a bad one", () => {
    const limit = (v?: string) => dailyLimit({ GENMAO_DAILY_GENERATIONS: v } as Env, "generation");
    expect(limit("25")).toBe(25);
    expect(limit("0")).toBe(0);
    for (const bad of ["", "ten", "Infinity"]) expect(limit(bad)).toBe(0);
    expect(limit(undefined)).toBe(10);
  });
});

describe("the chat cooldown", () => {
  it("counts per player, not per open tab", async () => {
    const code = await newTable();
    const first = await connect(code, "p", "Player");
    const token = await waitFor(() => welcomeToken(first) || undefined);
    const tabs = [first];
    for (let i = 0; i < 4; i++) tabs.push(await connect(code, "p", "Player", token));
    for (const tab of tabs) tab.send({ t: "chat", text: "hello" });
    await sleep(100);
    expect(first.messages.filter((m) => m.t === "chat")).toHaveLength(1);
  });
});
