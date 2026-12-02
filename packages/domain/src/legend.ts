/**
 * Legend unlocks (#377) — THE one table of what a Legend rank opens.
 *
 * Legend ranks are the past-L100 ranks of #348 (internal identifier
 * `paragon*`, display name "Legend"); the rank itself comes from the ONE
 * rank function, `paragonProgress` (ranks.ts) — never re-derived here.
 *
 * Legend ranks unlock real content and cosmetics:
 *   Legend 5  → Tier 7 hulls            (`hull.t7`, used by the ships module, #379)
 *   Legend 10 → planet structure level 8 (`structure.l8`, planet_config #378)
 *   Legend 20 → top luxury items        (`luxury.top`, used by the luxury module, #380)
 *   Legend 40 → exclusive title + insignia (`cosmetic.legend40`)
 *
 * This deliberately amends the #348 fairness note ("no Legend rank may feed
 * a level gate"): these gates sit ABOVE everything a season's level ladder
 * already opens (W3 is additive only — no existing gate moves), so a
 * captain who never passes L100 loses nothing they had before.
 *
 * Every gate site goes through {@link legendGateBlock} (pure) — the game
 * wraps it as `requireLegend` / `legendBlockReason` in util/gates.ts, so the
 * reason text a disabled button shows is exactly what the write path raises.
 */
import { xpForLevel, type ProgressionConfig } from "./progression.js";
import { LEGEND_TITLE_MIN_RANK, paragonProgress, paragonXpStepOf } from "./ranks.js";

export const LEGEND_UNLOCK_KEYS = ["hull.t7", "structure.l8", "luxury.top", "cosmetic.legend40"] as const;
export type LegendUnlockKey = (typeof LEGEND_UNLOCK_KEYS)[number];

export interface LegendUnlock {
  key: LegendUnlockKey;
  /** Legend rank that opens it (inclusive). */
  minLegend: number;
  /** `content` gates a write path; `cosmetic` is display-only (title + insignia). */
  kind: "content" | "cosmetic";
  title: string;
  detail: string;
}

/** THE table — ascending by rank. */
export const LEGEND_UNLOCKS: readonly LegendUnlock[] = [
  { key: "hull.t7", minLegend: 5, kind: "content", title: "Tier 7 hulls", detail: "The galaxy's top hull line opens to you." },
  {
    key: "structure.l8",
    minLegend: 10,
    kind: "content",
    title: "Planet structures level 8",
    detail: "Build every planet structure to its final level.",
  },
  { key: "luxury.top", minLegend: 20, kind: "content", title: "Top luxury items", detail: "The rarest luxury stock will trade with you." },
  {
    key: "cosmetic.legend40",
    minLegend: LEGEND_TITLE_MIN_RANK,
    kind: "cosmetic",
    title: "Legend title + insignia",
    detail: "An exclusive rank title and the Ascendant epithet, for the season.",
  },
];

/** The insignia `cosmetic.legend40` mints (registry row in insignia.ts, grant source `legend`). */
export const LEGEND_INSIGNIA_KEY = "legend_ascendant";

export function isLegendUnlockKey(key: string): key is LegendUnlockKey {
  return (LEGEND_UNLOCK_KEYS as readonly string[]).includes(key);
}

/** The row for a key (throws on an unknown key — keys are a closed union). */
export function legendUnlockFor(key: LegendUnlockKey): LegendUnlock {
  const row = LEGEND_UNLOCKS.find((u) => u.key === key);
  if (!row) throw new RangeError(`unknown legend unlock ${key}`);
  return row;
}

type LegendProgression = Pick<ProgressionConfig, "curve" | "paragonXpStep">;

/** A captain's Legend rank — the ONE rank function (paragonProgress), re-exported by intent. */
export function legendRankOf(xp: number, progression: LegendProgression): number {
  return paragonProgress(xp, progression).rank;
}

/** Total season XP that reaches Legend `rank` (null on an uncapped curve — no Legend there). */
export function xpForLegendRank(rank: number, progression: LegendProgression): number | null {
  if (progression.curve.maxLevel === null) return null;
  return xpForLevel(progression.curve.maxLevel, progression.curve) + Math.max(0, rank) * paragonXpStepOf(progression);
}

/**
 * The smallest WHOLE season XP at which `legendRankOf` reports `rank` (null on
 * an uncapped curve — no Legend there).
 *
 * XP is stored as an integer, but `xpForLegendRank` is not always one: a
 * season's pinned curve can carry a fractional divisor or Legend step, which
 * puts the exact threshold between two integers (staging's season-10,
 * 2026-11-11: Legend 40 at 4302390.253). Anything that compares STORED XP
 * with the threshold must use this instead — SQL above all, where a
 * fractional value is not a valid bigint parameter: the query fails outright,
 * and when that query is the tick's insignia sweep it takes the tick with it.
 *
 * It is defined through the rank function rather than by rounding, so it can
 * never disagree with the rank the captain is shown, floating point included.
 */
export function minWholeXpForLegendRank(rank: number, progression: LegendProgression): number | null {
  const exact = xpForLegendRank(rank, progression);
  if (exact === null) return null;
  if (rank <= 0) return 0; // every captain is at least Legend 0
  let xp = Math.max(0, Math.ceil(exact));
  // Rounding in the float arithmetic can leave the estimate one short or one
  // over; walk to the exact flip point of the one rank function.
  while (legendRankOf(xp, progression) < rank) xp += 1;
  while (xp > 0 && legendRankOf(xp - 1, progression) >= rank) xp -= 1;
  return xp;
}

export interface LegendGateBlock {
  key: LegendUnlockKey;
  minLegend: number;
  /** The captain's current Legend rank. */
  legend: number;
  /** THE message — the write path raises it, previews render it. */
  reason: string;
}

/**
 * THE Legend gate check. Null = open; otherwise why not. Pure: callers pass
 * the captain's season XP and the galaxy's progression config.
 */
export function legendGateBlock(
  captain: { xp: number },
  key: LegendUnlockKey,
  progression: LegendProgression
): LegendGateBlock | null {
  const unlock = legendUnlockFor(key);
  const legend = legendRankOf(captain.xp, progression);
  if (legend >= unlock.minLegend) return null;
  const cap = progression.curve.maxLevel;
  const reason =
    legend > 0
      ? `Requires Legend ${unlock.minLegend} (you are Legend ${legend})`
      : `Requires Legend ${unlock.minLegend} — earn Legend ranks with XP past level ${cap ?? "the cap"}`;
  return { key, minLegend: unlock.minLegend, legend, reason };
}

/** Keys a rank has opened, in table order. */
export function legendUnlocksEarned(rank: number): LegendUnlock[] {
  return LEGEND_UNLOCKS.filter((u) => rank >= u.minLegend);
}

export interface LegendUnlockStep extends LegendUnlock {
  unlocked: boolean;
  /** Total season XP the rank needs (null on an uncapped curve). */
  xpRequired: number | null;
  /** XP still to earn (0 once unlocked; null on an uncapped curve). */
  xpToGo: number | null;
  /** Days at `xpPerDay` (0 once unlocked; null at zero pace or uncapped). */
  daysAtPace: number | null;
}

/** The Legend half of the Captain's Log — every unlock against the captain's XP and pace. */
export function legendUnlockLadder(xp: number, progression: LegendProgression, xpPerDay: number): LegendUnlockStep[] {
  const rank = legendRankOf(xp, progression);
  return LEGEND_UNLOCKS.map((u) => {
    const unlocked = rank >= u.minLegend;
    const xpRequired = xpForLegendRank(u.minLegend, progression);
    const xpToGo = unlocked ? 0 : xpRequired === null ? null : Math.max(0, xpRequired - xp);
    return {
      ...u,
      unlocked,
      xpRequired,
      xpToGo,
      daysAtPace: unlocked ? 0 : xpToGo === null || xpPerDay <= 0 ? null : xpToGo / xpPerDay,
    };
  });
}
