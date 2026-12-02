/**
 * Hull tier gates (W3 #379: tiers 6 and 7) — THE one answer to "what does a
 * captain need to fly a tier-N hull", on any galaxy's own curve.
 *
 * - T1–T6 are LEVEL gates: the galaxy's `ship_tier` progression gate. T6
 *   (L85) is new in W3 and sits ABOVE every existing gate; live galaxies'
 *   stored progression rows predate it, so an absent T6 gate falls back to
 *   the shipped default (merge-on-load — no console paste), re-expressed at
 *   the same fraction of the ladder on a curve with a different cap. The
 *   existing T2–T5 gates are never moved.
 * - T7 is a LEGEND gate: the shared `hull.t7` unlock (legend.ts, #377 —
 *   Legend 5 = five `paragonXpStep`s past the level cap, over #444's ONE
 *   rank function). This file only maps tiers onto that key.
 *
 * Both the shipyard listing (lock reasons), the buy router (enforcement) and
 * deriveCatalogGatesForCurve (catalog `xpRequired`) read through here, so
 * the two gates on the door — catalog XP and progression — agree on every
 * curve by construction.
 */
import { DEFAULT_PROGRESSION_CONFIG, levelForXp, meetsLevelGate, xpForLevel, type ProgressionConfig } from "./progression.js";
import { legendGateBlock, legendUnlockFor, xpForLegendRank, type LegendUnlockKey } from "./legend.js";

/** Highest purchasable hull tier (W3 #379). */
export const HULL_MAX_TIER = 7;
export type HullTier = 1 | 2 | 3 | 4 | 5 | 6 | 7;

type GateProgression = Pick<ProgressionConfig, "curve" | "gates" | "paragonXpStep">;

/**
 * Hull tiers gated by a Legend unlock (legend.ts, #377) instead of a level.
 * The epic-hull follow-up extends tiers through these same two tables
 * (DEFAULT_PROGRESSION_CONFIG ship_tier gates + this map).
 */
export const HULL_TIER_LEGEND_KEYS: Readonly<Partial<Record<number, LegendUnlockKey>>> = { 7: "hull.t7" };

/** Least integer XP that holds the Legend unlock on this curve (null on an uncapped curve). */
function legendUnlockXp(progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">, key: LegendUnlockKey): number | null {
  const xp = xpForLegendRank(legendUnlockFor(key).minLegend, progression);
  return xp === null ? null : Math.ceil(xp);
}

// ---------------------------------------------------------------------------
// Hull tier gates
// ---------------------------------------------------------------------------

export type HullTierGate = { kind: "level"; level: number } | { kind: "legend"; rank: number; key: LegendUnlockKey };

function storedTierGate(progression: GateProgression, tier: number): number | null {
  return progression.gates.find((g) => g.contentKind === "ship_tier" && g.contentKey === String(tier))?.minLevel ?? null;
}

/**
 * The gate on a hull tier for this galaxy. Level gates read the stored
 * `ship_tier` gate; a tier the stored ladder predates (T6 on live rows) gets
 * the shipped default, scaled to this curve's cap and kept strictly above
 * the stored tiers below it. A config with NO ship_tier gates at all keeps
 * the historical fail-open (level 1) — derivation never invents a ladder.
 */
export function hullTierGate(progression: GateProgression, tier: number): HullTierGate {
  const key = HULL_TIER_LEGEND_KEYS[tier];
  if (key) return { kind: "legend", rank: legendUnlockFor(key).minLegend, key };
  const stored = storedTierGate(progression, tier);
  if (stored !== null) return { kind: "level", level: stored };
  const fallback = storedTierGate(DEFAULT_PROGRESSION_CONFIG, tier);
  const storedTiers = progression.gates.filter((g) => g.contentKind === "ship_tier");
  if (fallback === null || storedTiers.length === 0) return { kind: "level", level: 1 };
  const defMax = DEFAULT_PROGRESSION_CONFIG.curve.maxLevel!;
  const max = progression.curve.maxLevel;
  // Same fraction of the ladder on a different cap (the 100-ladder remap).
  let level = max === null || max === defMax ? fallback : Math.round(1 + ((fallback - 1) * (max - 1)) / (defMax - 1));
  const below = storedTiers.filter((g) => Number(g.contentKey) < tier).map((g) => g.minLevel);
  if (below.length > 0) level = Math.max(level, Math.max(...below) + 1);
  if (max !== null) level = Math.min(level, max);
  return { kind: "level", level };
}

/** Least integer XP that clears a hull tier's gate on this curve (null = never reachable here). */
export function hullTierGateXp(progression: GateProgression, tier: number): number | null {
  const gate = hullTierGate(progression, tier);
  if (gate.kind === "legend") return legendUnlockXp(progression, gate.key);
  return Math.ceil(xpForLevel(gate.level, progression.curve));
}

/** Display label for a gate: "Level 85" / "Legend 5". */
export function hullTierGateLabel(gate: HullTierGate): string {
  return gate.kind === "legend" ? `Legend ${gate.rank}` : `Level ${gate.level}`;
}

/**
 * Why a captain can't fly this tier yet (null = clear). The level message is
 * the same text util/gates.ts levelBlockReason raises; the Legend message is
 * legendGateBlock's (= requireLegend's).
 */
export function hullTierBlockReason(progression: GateProgression, xp: number, tier: number): string | null {
  const gate = hullTierGate(progression, tier);
  if (gate.kind === "level") {
    if (meetsLevelGate(xp, gate.level, progression.curve)) return null;
    return `Requires level ${gate.level} (you are level ${levelForXp(xp, progression.curve)})`;
  }
  return legendGateBlock({ xp }, gate.key, progression)?.reason ?? null;
}

// ---------------------------------------------------------------------------
// Epic ascension (#383): an epic commissioned at T5 counts as the highest hull
// tier its owner's gates clear — T6 at the T6 gate (L85), T7 at the T7 gate
// (Legend 5). Read through the SAME hullTierBlockReason the shipyard uses, so
// an epic can never out-run what its owner could buy.
// ---------------------------------------------------------------------------

/** The tier every epic is commissioned at — and the floor it never drops below. */
export const EPIC_BASE_TIER = 5;

/** The tier an epic flies at for an owner with `xp` on this galaxy's curve. */
export function epicTierFor(progression: GateProgression, xp: number): HullTier {
  for (let tier = HULL_MAX_TIER; tier > EPIC_BASE_TIER; tier--) {
    if (hullTierBlockReason(progression, xp, tier) === null) return tier as HullTier;
  }
  return EPIC_BASE_TIER;
}

/** The next tier an epic would ascend to and what opens it (null at the top). */
export function epicNextTier(
  progression: GateProgression,
  xp: number
): { tier: HullTier; unlock: string; reason: string } | null {
  const current = epicTierFor(progression, xp);
  if (current >= HULL_MAX_TIER) return null;
  const tier = (current + 1) as HullTier;
  return {
    tier,
    unlock: hullTierGateLabel(hullTierGate(progression, tier)),
    reason: hullTierBlockReason(progression, xp, tier) ?? "",
  };
}
