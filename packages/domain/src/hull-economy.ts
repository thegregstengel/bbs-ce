/**
 * Hull economy rules (`hull_economy` game_config key) — W4 "next season":
 *
 * - #395 PvP cash loot caps by hull tier. The winner of a PvP fight takes a
 *   slice of the loser's WALLET (never the bank — the resolver only ever sees
 *   wallet credits), capped by the winner's hull tier. Today's caps are v1's
 *   5k…200k over T1–T5 (T6/T7 clamp to the T5 cap). Next season: 10k…500k
 *   across all seven tiers. PvP loot stays a zero-sum transfer (ledger-exempt).
 * - #396 upgrade-rung refund on trade-in. When a hull is TRADED IN through the
 *   #349 swap (`keepOldHull: false`), the stat rungs bought on it refund this
 *   fraction of their catalog price (quoteHullSwap — the one formula). Today:
 *   none.
 *
 * NEXT-SEASON ONLY: both rules are switched by values PINNED onto the galaxy
 * when a season is created (`pinSeasonHullEconomy`, @bbs/jobs). A galaxy with
 * no stored row — the live season — resolves to {@link LEGACY_HULL_ECONOMY_CONFIG}
 * (every field absent) and behaves bit-identically to before.
 */
import { TIER_CREDIT_CAPS } from "./combat/participants.js";
import { HULL_MAX_TIER } from "./hull-tier-gates.js";

export interface HullEconomyConfig {
  /**
   * PvP wallet-loot cap by the WINNER's hull tier, index 0 = T1 … index 6 =
   * T7 (#395). Absent = the legacy {@link TIER_CREDIT_CAPS} (T6/T7 share T5's).
   */
  pvpCreditCapsByTier?: number[];
  /**
   * Fraction of the traded-in hull's stat-rung catalog value credited back on
   * a #349 trade-in (#396). Absent / 0 = no refund (legacy).
   */
  tradeInRungRefundRate?: number;
}

/** The live-season shape: nothing set → today's behaviour exactly. */
export const LEGACY_HULL_ECONOMY_CONFIG: HullEconomyConfig = {};

/**
 * Default hull economy rules pinned at new season creation. Caps start at
 * 10k/30k/80k for T1-T3, then climb smoothly to 500k at T7 so top hulls carry
 * real wealth exposure without any one kill emptying a mid-tier wallet.
 */
export const NEXT_SEASON_HULL_ECONOMY_CONFIG: Required<HullEconomyConfig> = {
  pvpCreditCapsByTier: [10_000, 30_000, 80_000, 150_000, 250_000, 375_000, 500_000],
  tradeInRungRefundRate: 0.5,
};

/** Stored rows are partial: absent fields stay absent (= legacy for that rule). */
export function mergeStoredHullEconomyConfig(stored: Partial<HullEconomyConfig> | null | undefined): HullEconomyConfig {
  return { ...LEGACY_HULL_ECONOMY_CONFIG, ...(stored ?? {}) };
}

export function validateHullEconomyConfig(config: HullEconomyConfig): string[] {
  const errors: string[] = [];
  const caps = config.pvpCreditCapsByTier;
  if (caps !== undefined) {
    if (!Array.isArray(caps) || caps.length !== HULL_MAX_TIER) {
      errors.push(`pvpCreditCapsByTier must be an array of ${HULL_MAX_TIER} caps (T1…T${HULL_MAX_TIER})`);
    } else {
      caps.forEach((c, i) => {
        if (!Number.isInteger(c) || c < 0) errors.push(`pvpCreditCapsByTier[${i}] must be a non-negative integer`);
        else if (i > 0 && c < caps[i - 1]!) errors.push(`pvpCreditCapsByTier must not decrease (T${i + 1} < T${i})`);
      });
    }
  }
  const rate = config.tradeInRungRefundRate;
  if (rate !== undefined && (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1)) {
    errors.push("tradeInRungRefundRate must be a number in [0, 1]");
  }
  return errors;
}

/** The PvP wallet-loot cap for a winner flying a hull of `tier`. */
export function pvpCreditCapFor(config: HullEconomyConfig, tier: number): number {
  const caps = config.pvpCreditCapsByTier;
  if (!caps) return TIER_CREDIT_CAPS[Math.min(Math.max(tier, 1), TIER_CREDIT_CAPS.length) - 1]!;
  return caps[Math.min(Math.max(tier, 1), caps.length) - 1]!;
}
