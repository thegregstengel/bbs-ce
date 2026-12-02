/** Small helpers for nav extras — kept separate to stay import-cycle-free. */
import { eq } from "drizzle-orm";
import { players, type Db } from "@bbs/db";
import { getProgressionConfig, getXpMultiplier } from "./config.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import type { PlayerRow } from "./players.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Landmark XP rides the landmarks source (progression §3 — multiplied, never
 * bypassed).
 *
 * It said that before it was true: the season multiplier was never applied
 * here, so landmarks paid flat while every other faucet scaled with the dial
 * (found by xp-telemetry.test.ts, 2026-08-15).
 */
export async function applyXpAwardSource(
  tx: Tx,
  player: PlayerRow,
  baseXp: number,
  now: Date
): Promise<{ gained: number; fields: { xp?: number; level?: number } }> {
  if (baseXp <= 0) return { gained: 0, fields: {} };
  const progression = await getProgressionConfig(tx as never, player.galaxyId);
  const xpMultiplier = await getXpMultiplier(tx as never, player.galaxyId);
  // THE one path (util/xp.ts) — weight × season dial × the XP booster.
  const gain = applyXpGain(player, baseXp, "landmarks", progression, xpMultiplier, now);
  await recordXpDaily(tx as never, {
    galaxyId: player.galaxyId,
    playerId: player.id,
    source: "landmarks",
    gained: gain.gained,
  });
  return { gained: gain.gained, fields: { xp: gain.xp, level: gain.level } };
}

/** Galaxy-size-aware scatter (world spec §5's shared destination helper, first consumer). */
export function resolveScatter(rng: () => number, sectorCount: number, exclude: number): number {
  let target = Math.floor(rng() * sectorCount);
  if (target === exclude) target = (target + 1) % sectorCount;
  return target;
}
