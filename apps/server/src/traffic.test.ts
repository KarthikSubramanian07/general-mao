import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { Env } from "./env.js";
import { type Client, connect, newTable, sleep, waitFor } from "./test-client.js";

const table = (env as Env).Table;
const snapshots = (c: Client) =>
  c.messages.flatMap((m) => (m.t === "snapshot" ? [m.chat.map((line) => line.text)] : []));

it("sends the chat so far once, to whoever just connected", async () => {
  const code = await newTable();
  const a = await connect(code, "a", "Ada");
  await waitFor(() => a.latestSnapshot());
  a.send({ t: "chat", text: "first" });
  await sleep(50);

  const b = await connect(code, "b", "Bo");
  await waitFor(() => b.latestSnapshot());
  b.send({ t: "chat", text: "second" });
  await sleep(50);

  expect(snapshots(b)).toEqual([["first"], []]);
  expect(snapshots(a).flat()).toEqual([]);
  expect(a.messages.filter((m) => m.t === "chat")).toHaveLength(2);
});

it("saves the secret rules and settings so a restarted table carries on", async () => {
  const code = await newTable({ config: { mode: "practice" } });
  const a = await connect(code, "a", "Ada");
  await connect(code, "b", "Bo");
  a.send({ t: "config", config: { difficulty: "brutal" } });
  a.send({ t: "start" });
  await waitFor(() => (a.latestSnapshot()?.state.phase === "playing" ? true : undefined));

  await runInDurableObject(table.get(table.idFromName(code)), async (self, state) => {
    const live = self as unknown as Record<string, unknown>;
    for (const key of ["state", "meta", "ruleset"]) {
      expect(await state.storage.get(key)).toEqual(live[key]);
    }
  });
});
