/**
 * The daily cap on paid requests, shared by every table. Once it is reached
 * the provider falls back to the stub, so games go on without spending.
 */

import type { PaidCall } from "@mao/ai";
import type { Env } from "./env.js";

/**
 * The one Table object that counts for all of them. Its name is not a valid table
 * code, so no player can reach it. It shares the table class because a class of
 * its own would need a Durable Object migration.
 */
export const SPEND_COUNTER = "spend-counter";

/** A request is counted whether or not it succeeds, so these are upper bounds. */
const DEFAULT_DAILY: Record<PaidCall, number> = { generation: 10, judgment: 300 };

/** An unreadable setting means no paid requests, never unlimited ones. */
export function dailyLimit(
  env: Pick<Env, "GENMAO_DAILY_GENERATIONS" | "GENMAO_DAILY_JUDGMENTS">,
  kind: PaidCall,
): number {
  const raw = kind === "generation" ? env.GENMAO_DAILY_GENERATIONS : env.GENMAO_DAILY_JUDGMENTS;
  if (raw === undefined) return DEFAULT_DAILY[kind];
  const limit = String(raw).trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(limit) ? limit : 0;
}

export interface PaidCallCount extends Record<PaidCall, number> {
  /** UTC date, so the count starts over at midnight UTC. */
  day: string;
}
