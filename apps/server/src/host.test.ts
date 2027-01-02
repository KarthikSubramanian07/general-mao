import { env, runDurableObjectAlarm } from "cloudflare:test";
import { expect, it } from "vitest";
import type { Env } from "./env.js";
import { type Client, connect, newTable, sleep, waitFor, welcomeToken } from "./test-client.js";

const table = (env as Env).Table;
/** Runs the pending alarm now; resolves to false when none was set. */
const graceEnds = (code: string) => runDurableObjectAlarm(table.get(table.idFromName(code)));
const hosts = (c: Client) =>
  c
    .latestSnapshot()
    ?.state.players.filter((p) => p.isHost)
    .map((p) => p.name);

async function join(code: string, name: string, token = ""): Promise<Client> {
  const c = await connect(code, name, name, token);
  await waitFor(() => c.latestSnapshot());
  return c;
}

it("hands the table to someone present when the host stays away", async () => {
  const code = await newTable();
  const host = await join(code, "Host");
  await join(code, "B");
  const c = await join(code, "C");
  host.close();
  await sleep(50);
  expect(hosts(c)).toEqual(["Host"]);

  expect(await graceEnds(code)).toBe(true);
  await sleep(50);
  expect(hosts(c)).toEqual(["B"]);
});

it("keeps the role with a host who only reloaded", async () => {
  const code = await newTable();
  const host = await join(code, "Host");
  const b = await join(code, "B");
  const token = welcomeToken(host);
  host.close();
  await sleep(50);
  await join(code, "Host", token);
  await graceEnds(code);
  await sleep(50);
  expect(hosts(b)).toEqual(["Host"]);
});

it("does not strand someone who arrives after the host left an empty table", async () => {
  const code = await newTable();
  const host = await join(code, "Host");
  host.close();
  await sleep(50);
  await graceEnds(code);

  const late = await join(code, "Late");
  expect(await graceEnds(code)).toBe(true);
  await sleep(50);
  expect(hosts(late)).toEqual(["Late"]);
});
