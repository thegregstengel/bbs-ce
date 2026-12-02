/**
 * THE one XP→level write path (progression spec §3/§7.1).
 *
 * `players.level` is a DERIVED column: it must always equal
 * `levelForXp(players.xp, progression.curve)` for the player's galaxy.
 * Calling `levelForXp(xp)` without the curve silently falls back to
 * DEFAULT_XP_CURVE (unbounded, divisor 100), so a season whose curve caps at
 * L50 saw the stored level oscillate per action depending on which write path
 * ran last (live playtest 2026-08-03: 55 → 50 → 56 → 50 over ~3k XP).
 *
 * Every site that writes `players.xp` MUST build its update fields from
 * `applyXpGain` (or `levelFieldsFor` when the gain was already computed).
 */
import { awardXp, boosterMultiplier, levelForXp, type ProgressionConfig, type XpSource } from "@bbs/domain";

/** The player fields the XP path reads: current total + live boosters. */
export interface XpHolder {
  xp: number;
  /** `players.boosters` jsonb — the XP booster multiplies every gain. */
  boosters: unknown;
}

export interface XpGainResult {
  /** XP actually granted (base × source weight × season multiplier × XP booster). */
  gained: number;
  /** New XP total — write this to players.xp. */
  xp: number;
  /** Curve-aware level for `xp` — write this to players.level. */
  level: number;
}

/**
 * Award XP through the one path and derive the level from the SAME curve the
 * gates use. `base` is the raw, pre-weight amount. Takes the PLAYER (not a
 * bare xp number) so the XP booster can never be skipped: before 2026-09-29
 * only the mission claim read it, and an active booster looked inert.
 */
export function applyXpGain(
  player: XpHolder,
  base: number,
  source: XpSource,
  progression: ProgressionConfig,
  seasonMultiplier = 1,
  now: Date = new Date()
): XpGainResult {
  const gained = awardXp(base, source, progression, seasonMultiplier, boosterMultiplier(player.boosters, "xp", now));
  const xp = player.xp + gained;
  return { gained, xp, level: levelForXp(xp, progression.curve) };
}

/**
 * The `{ xp, level }` update pair for an already-computed XP total. Use when
 * the gain came from `awardXp` earlier in the write path.
 */
export function levelFieldsFor(xp: number, progression: ProgressionConfig): { xp: number; level: number } {
  return { xp, level: levelForXp(xp, progression.curve) };
}

/**
 * Pacing telemetry lives in @bbs/jobs (the events/mission faucets are there
 * too). Re-exported here so every faucet reaches BOTH halves of the one XP
 * path — compute and record — through a single import.
 */
export { recordXpDaily } from "@bbs/jobs";
