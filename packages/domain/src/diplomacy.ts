/**
 * NPC diplomacy — the interaction layer on pending encounters (v1
 * interactV1 port). Pirates take bribes, traders take (and lose) money,
 * patrols take a look at your cargo.
 */

import { DEFAULT_CLEAN_SCAN_ALIGNMENT } from "./smuggling.js";

export interface DiplomacyConfig {
  /** Pirate bribe cost by NPC tier (1-5). */
  pirateBribeCostByTier: number[];
  pirateBribeBaseSuccess: number;
  /** Bonus success when the briber is pirate-aligned (alignment < -threshold). */
  alignedBonus: number;
  alignedThreshold: number;
  fedBribeBaseSuccess: number;
  fedBribeFailFine: number;
  /** Alignment deltas. */
  alignBribeSuccess: number;
  alignBribeFail: number;
  /**
   * Voluntary submit-to-scan with clean holds. Shares its default with the
   * AUTOMATIC customs scan (SmugglingConfig.alignmentCleanScan) — one number,
   * two deeds, so the lawful ramp cannot drift apart between the two paths.
   */
  alignCleanScan: number;
  /** Trader commerce markup over engine prices. */
  traderMarkup: number;
  /** Robbing requires deep criminality. */
  robAlignmentGate: number;
  robBaseSuccess: number;
  /** Robbery loot: fraction of a tier-scaled purse. */
  robPurseByTier: number[];
  alignRob: number;
  /** Hours the wronged trader faction stays hostile. */
  traderGrudgeHours: number;
}

export const DEFAULT_DIPLOMACY_CONFIG: DiplomacyConfig = {
  pirateBribeCostByTier: [500, 1_500, 4_000, 10_000, 25_000],
  pirateBribeBaseSuccess: 0.65,
  alignedBonus: 0.15,
  alignedThreshold: 300,
  fedBribeBaseSuccess: 0.6,
  fedBribeFailFine: 2_000,
  alignBribeSuccess: -1,
  alignBribeFail: -2,
  alignCleanScan: DEFAULT_CLEAN_SCAN_ALIGNMENT,
  traderMarkup: 1.5,
  robAlignmentGate: -500,
  robBaseSuccess: 0.6,
  robPurseByTier: [2_000, 5_000, 12_000, 25_000, 50_000],
  alignRob: -2,
  traderGrudgeHours: 4,
};

export function validateDiplomacyConfig(config: DiplomacyConfig): string[] {
  const errors: string[] = [];
  if (config.pirateBribeCostByTier.length !== 5) errors.push("diplomacy: need 5 pirate bribe tiers");
  if (config.robPurseByTier.length !== 5) errors.push("diplomacy: need 5 rob purse tiers");
  for (const p of [config.pirateBribeBaseSuccess, config.fedBribeBaseSuccess, config.robBaseSuccess]) {
    if (p <= 0 || p >= 1) errors.push("diplomacy: success rates must be in (0,1)");
  }
  return errors;
}

export function bribeCostForTier(config: DiplomacyConfig, tier: number): number {
  return config.pirateBribeCostByTier[Math.min(4, Math.max(0, tier - 1))]!;
}

export function robPurseForTier(config: DiplomacyConfig, tier: number): number {
  return config.robPurseByTier[Math.min(4, Math.max(0, tier - 1))]!;
}

/** Bribe success chance with the criminal discount. */
export function bribeSuccessChance(config: DiplomacyConfig, base: number, alignment: number): number {
  return Math.min(0.95, base + (alignment < -config.alignedThreshold ? config.alignedBonus : 0));
}
