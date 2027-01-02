import { validateRuleset } from "@mao/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeAIProvider } from "./claude.js";
import type { AllowPaidCall, RulesetRequest } from "./types.js";

const request: RulesetRequest = {
  mode: "classic",
  difficulty: "standard",
  themeId: null,
  byoRules: null,
  seed: "seed-1",
  playerCount: 3,
};

function reply(text: string): Response {
  return Response.json({
    id: "msg",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

/** Stands in for the network: these tests never leave the process. */
const network = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  network.mockReset();
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const provider = (allowPaidCall: AllowPaidCall) =>
  new ClaudeAIProvider({ apiKey: "test", allowPaidCall });

describe("the spend gate", () => {
  it.each([
    ["says no", async () => false],
    [
      "cannot answer",
      async () => {
        throw new Error("counter unavailable");
      },
    ],
  ])("makes no request when it %s, and play goes on", async (_name, allow) => {
    const ai = provider(allow);
    expect(validateRuleset(await ai.generateRuleset(request)).ok).toBe(true);
    expect(await ai.judgeSpeech("Is seven special?", "asking a question")).toBe(true);
    expect(network).not.toHaveBeenCalled();
  });

  it("is asked before every attempt, not once per match", async () => {
    network.mockImplementation(async () => reply("not json"));
    let left = 2;
    const ruleset = await provider(async () => left-- > 0).generateRuleset(request);
    expect(network).toHaveBeenCalledTimes(2);
    expect(validateRuleset(ruleset).ok).toBe(true);
  });

  it("is not bypassed by hidden retries when the service errors", async () => {
    network.mockImplementation(async () => new Response("{}", { status: 500 }));
    await provider(async () => true).judgeSpeech("hello", "asking a question");
    expect(network).toHaveBeenCalledTimes(1);
  });
});

describe("a request that never answers", () => {
  it("gives the table a curated ruleset after two minutes", async () => {
    vi.useFakeTimers();
    network.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const settled = vi.fn();
    void provider(async () => true)
      .generateRuleset(request)
      .then(settled);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(settled).toHaveBeenCalledOnce();
    expect(network).toHaveBeenCalledTimes(1);
  });
});
