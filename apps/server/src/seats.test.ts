import { describe, expect, it } from "vitest";
import { connect, newTable, sleep, waitFor, welcomeToken } from "./test-client.js";

describe("a spectator who connected under a player's id first", () => {
  it("never sees that player's hand and cannot act for the seat", async () => {
    const code = await newTable();
    const host = await connect(code, "host", "Host");
    await waitFor(() => host.latestSnapshot());
    const spy = await connect(code, "victim", "Spy", "", true);
    await waitFor(() => spy.latestSnapshot());
    const victim = await connect(code, "victim", "Victim");
    await waitFor(() => victim.latestSnapshot());

    spy.send({ t: "set-name", name: "Renamed" });
    spy.send({ t: "stand" });
    await sleep(50);
    const names = host.latestSnapshot()?.state.players.map((p) => p.name);
    expect(names).toEqual(["Host", "Victim"]);

    host.send({ t: "start" });
    const dealt = await waitFor(() => {
      const s = victim.latestSnapshot();
      return s?.state.phase === "playing" ? s : undefined;
    });
    expect(dealt.you.hand.length).toBeGreaterThan(0);

    spy.send({ t: "point-of-order" });
    await sleep(50);
    expect(host.latestSnapshot()?.state.phase).toBe("playing");
    for (const m of spy.messages) {
      if (m.t !== "snapshot") continue;
      expect(m.you).toMatchObject({ hand: [], seat: null, spectator: true });
    }
  });
});

describe("giving up a seat", () => {
  it("drops the claim of every tab, so none sees the next holder's hand", async () => {
    const code = await newTable();
    const host = await connect(code, "host", "Host");
    await waitFor(() => host.latestSnapshot());
    const first = await connect(code, "shared", "First");
    const token = await waitFor(() => welcomeToken(first) || undefined);
    const second = await connect(code, "shared", "First", token);
    await waitFor(() => second.latestSnapshot());

    first.send({ t: "stand" });
    await sleep(50);
    const next = await connect(code, "shared", "Next");
    await waitFor(() => next.latestSnapshot());
    host.send({ t: "start" });
    await waitFor(() => (next.latestSnapshot()?.you.hand.length ? true : undefined));
    await sleep(50);

    expect(second.latestSnapshot()?.state.phase).toBe("playing");
    expect(second.latestSnapshot()?.you.hand).toEqual([]);
  });

  it("lets the player sit down again", async () => {
    const code = await newTable();
    const player = await connect(code, "p", "Player");
    await waitFor(() => player.latestSnapshot());
    player.send({ t: "stand" });
    await waitFor(() => (player.latestSnapshot()?.you.seat === null ? true : undefined));
    player.send({ t: "sit" });
    const snap = await waitFor(() => {
      const s = player.latestSnapshot();
      return s?.you.seat === 0 ? s : undefined;
    });
    expect(snap.you).toMatchObject({ name: "Player", isHost: true, spectator: false });
  });
});
