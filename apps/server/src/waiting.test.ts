import { env, runInDurableObject } from "cloudflare:test";
import { StubAIProvider } from "@mao/ai";
import type { PublicGameState } from "@mao/protocol";
import { describe, expect, it } from "vitest";
import type { Env } from "./env.js";
import { type Client, connect, newTable, sleep, waitFor } from "./test-client.js";

const table = (env as Env).Table;

/** Reach into the table's private fields, to stand in for a slow or odd provider. */
function patchTable(code: string, patch: (self: Record<string, unknown>) => void): Promise<void> {
  return runInDurableObject(table.get(table.idFromName(code)), (self) =>
    patch(self as unknown as Record<string, unknown>),
  );
}

async function seat(code: string, names: string[]): Promise<Client[]> {
  const clients: Client[] = [];
  for (const name of names) {
    const c = await connect(code, name, name);
    await waitFor(() => c.latestSnapshot());
    clients.push(c);
  }
  return clients;
}

const state = (c: Client): PublicGameState | undefined => c.latestSnapshot()?.state;
const stub = new StubAIProvider();

describe("while the rules are being drawn up", () => {
  const slow = {
    generateRuleset: async (req: Parameters<typeof stub.generateRuleset>[0]) => {
      await sleep(150);
      return stub.generateRuleset(req);
    },
  };

  it("does not deal to an empty bench, and the lobby still works", async () => {
    const code = await newTable();
    const [host, guest] = (await seat(code, ["Host", "Guest"])) as [Client, Client];
    await patchTable(code, (self) => Object.assign(self, { ai: slow }));

    host.send({ t: "start" });
    await sleep(30);
    guest.send({ t: "stand" });
    await sleep(250);
    expect(state(host)).toMatchObject({ phase: "lobby" });

    guest.send({ t: "sit" });
    await sleep(30);
    host.send({ t: "start" });
    await waitFor(() => (state(host)?.phase === "playing" ? true : undefined));
  });

  it("does not let the mode change under the match being prepared", async () => {
    const code = await newTable();
    const [host] = (await seat(code, ["Host", "Guest"])) as [Client, Client];
    await patchTable(code, (self) => Object.assign(self, { ai: slow }));
    host.send({ t: "start" });
    await sleep(30);
    host.send({ t: "config", config: { mode: "practice" } });
    await waitFor(() => (state(host)?.phase === "playing" ? true : undefined));
    expect(state(host)).toMatchObject({ config: { mode: "classic" }, revealedRules: null });
  });
});

it("starts a full table even when the drafted hand is too big for the deck", async () => {
  const code = await newTable();
  const clients = await seat(code, ["A", "B", "C", "D", "E", "F"]);
  await patchTable(code, (self) =>
    Object.assign(self, {
      ai: {
        generateRuleset: async (req: Parameters<typeof stub.generateRuleset>[0]) => {
          const drafted = await stub.generateRuleset(req);
          return { ...drafted, base: { ...drafted.base, handSize: 9 } };
        },
      },
    }),
  );
  const host = clients[0] as Client;
  host.send({ t: "start" });
  await waitFor(() => (state(host)?.phase === "playing" ? true : undefined));
  expect(state(host)?.players.map((p) => p.handCount)).toEqual(Array(6).fill(7));
});

describe("while a chat line is being judged", () => {
  it("counts a declaration from when it was spoken, then charges for the line", async () => {
    const code = await newTable();
    const [host, guest] = (await seat(code, ["Host", "Guest"])) as [Client, Client];
    host.send({ t: "start" });
    await waitFor(() => (state(guest)?.phase === "playing" ? true : undefined));
    await patchTable(code, (self) => {
      const ruleset = self.ruleset as Record<string, unknown>;
      const game = self.state as Record<string, unknown>;
      Object.assign(self, {
        ai: {
          judgeSpeech: async () => {
            await sleep(150);
            return true;
          },
        },
        ruleset: {
          ...ruleset,
          rules: [
            {
              kind: "prohibition",
              id: "judged",
              describe: "",
              forbid: { semantic: "x" },
              category: "prohibited-speech",
              penaltyCards: 1,
            },
          ],
        },
      });
      game.currentSeat = 1;
      game.pendingObligations = [
        {
          ruleId: "say-mao",
          seat: 0,
          category: "failure-to-announce",
          penaltyCards: 1,
          speech: { phrase: "mao", match: "contains" },
          createdAtAction: game.actionCounter,
        },
      ];
    });

    host.send({ t: "chat", text: "mao" });
    await sleep(30);
    guest.send({ t: "draw" });
    await sleep(300);
    expect(state(host)?.ledger.map((e) => [e.playerName, e.category])).toEqual([
      ["Host", "prohibited-speech"],
    ]);
  });
});
