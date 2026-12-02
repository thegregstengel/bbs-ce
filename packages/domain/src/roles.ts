/**
 * Roles — meta-social spec §6 (signed 2026-07-08). Four branches, tier 0–5,
 * PURE functions of season stats, no player choice. Roles are SEASON-scoped:
 * they derive from the per-season stat counters and die with the season —
 * the cosmetic-prestige doctrine governs only what crosses seasons, and
 * nothing here does.
 *
 * The smuggler retarget is the decision's headline: v1 derived the branch
 * from criminal *alignment* (rewarding murder, not smuggling); BBS2 derives
 * it from smuggling *volume* — the `contrabandSold` stat the smuggling
 * module already counts.
 *
 * Perks apply at their SINGLE consumption sites (spec §7 invariant 5):
 * - Trader   → taxRateFor(..., reductions) in the trade tx + quote sheets
 * - Smuggler → patrolScanChance(..., roleReduction) — the smuggling spec §5 slot
 * - Fighter  → CombatParticipant.roleCombatBonus in the resolver's common multipliers
 * - Explorer → warpTurnCost(..., roleTurnDiscount), never tesseract
 */

export const ROLE_BRANCHES = ["trader", "smuggler", "fighter", "explorer"] as const;
export type RoleBranch = (typeof ROLE_BRANCHES)[number];

/** The season-stat key each branch derives from (spec §6 table). */
export const ROLE_DRIVING_STATS: Record<RoleBranch, string> = {
  trader: "tradesCompleted",
  smuggler: "contrabandSold",
  fighter: "kills",
  explorer: "sectorsExplored",
};

export interface RolesConfig {
  /** Ascending thresholds for tiers 1..5, per branch. */
  trader: { thresholds: number[]; taxReductionPerTier: number; taxReductionCap: number };
  smuggler: { thresholds: number[]; scanReductionPerTier: number; scanReductionCap: number };
  fighter: { thresholds: number[]; combatBonusPerTier: number; combatBonusCap: number };
  explorer: { thresholds: number[]; warpTurnDiscountByTier: number[] };
}

/** Spec §6 defaults (rates are fractions: 0.4pp = 0.004). */
export const DEFAULT_ROLES_CONFIG: RolesConfig = {
  trader: { thresholds: [15, 40, 90, 175, 300], taxReductionPerTier: 0.004, taxReductionCap: 0.02 },
  smuggler: { thresholds: [25, 75, 180, 350, 600], scanReductionPerTier: 0.02, scanReductionCap: 0.08 },
  fighter: { thresholds: [4, 12, 30, 60, 110], combatBonusPerTier: 0.01, combatBonusCap: 0.05 },
  explorer: { thresholds: [20, 60, 140, 280, 500], warpTurnDiscountByTier: [1, 1, 2, 2, 3] },
};

export const ROLE_TIER_MAX = 5;

export function validateRolesConfig(config: RolesConfig): string[] {
  const errors: string[] = [];
  const checkThresholds = (branch: RoleBranch, thresholds: number[]) => {
    if (thresholds.length !== ROLE_TIER_MAX) errors.push(`roles: ${branch} needs exactly ${ROLE_TIER_MAX} thresholds`);
    for (let i = 0; i < thresholds.length; i++) {
      const t = thresholds[i]!;
      if (!Number.isInteger(t) || t <= 0) errors.push(`roles: ${branch} threshold ${i + 1} must be a positive integer`);
      if (i > 0 && t <= thresholds[i - 1]!) errors.push(`roles: ${branch} thresholds must strictly ascend`);
    }
  };
  for (const branch of ROLE_BRANCHES) checkThresholds(branch, config[branch].thresholds);

  if (config.trader.taxReductionPerTier <= 0) errors.push("roles: trader per-tier reduction must be positive");
  if (config.trader.taxReductionCap <= 0 || config.trader.taxReductionCap > 0.05) {
    errors.push("roles: trader tax reduction cap out of range (0, 0.05]");
  }
  if (config.smuggler.scanReductionPerTier <= 0) errors.push("roles: smuggler per-tier reduction must be positive");
  if (config.smuggler.scanReductionCap <= 0 || config.smuggler.scanReductionCap > 0.2) {
    errors.push("roles: smuggler scan reduction cap out of range (0, 0.2]");
  }
  if (config.fighter.combatBonusPerTier <= 0) errors.push("roles: fighter per-tier bonus must be positive");
  if (config.fighter.combatBonusCap <= 0 || config.fighter.combatBonusCap > 0.1) {
    errors.push("roles: fighter combat bonus cap out of range (0, 0.1]");
  }
  const discounts = config.explorer.warpTurnDiscountByTier;
  if (discounts.length !== ROLE_TIER_MAX) errors.push(`roles: explorer needs exactly ${ROLE_TIER_MAX} warp discounts`);
  for (let i = 0; i < discounts.length; i++) {
    const d = discounts[i]!;
    if (!Number.isInteger(d) || d < 0) errors.push(`roles: explorer warp discount ${i + 1} must be a non-negative integer`);
    if (i > 0 && d < discounts[i - 1]!) errors.push("roles: explorer warp discounts must not descend");
  }
  return errors;
}

/** Tier from an ascending threshold ladder (inclusive: value == threshold earns the tier). */
export function roleTierFor(thresholds: number[], value: number): number {
  let tier = 0;
  for (const threshold of thresholds) {
    if (value >= threshold) tier += 1;
    else break;
  }
  return tier;
}

export type RoleTiers = Record<RoleBranch, number>;

/** Pure derivation from a player's SEASON stats — no player choice, no storage. */
export function deriveRoles(stats: Record<string, number>, config: RolesConfig = DEFAULT_ROLES_CONFIG): RoleTiers {
  const tiers = {} as RoleTiers;
  for (const branch of ROLE_BRANCHES) {
    tiers[branch] = roleTierFor(config[branch].thresholds, stats[ROLE_DRIVING_STATS[branch]] ?? 0);
  }
  return tiers;
}

// ── Perk value functions — each consumed at exactly one site ────────────────

/** Trader: tax −0.4pp/tier, capped (spec: 2pp). Returns a rate fraction. */
export function traderTaxReduction(config: RolesConfig, stats: Record<string, number>): number {
  const tier = roleTierFor(config.trader.thresholds, stats[ROLE_DRIVING_STATS.trader] ?? 0);
  return Math.min(config.trader.taxReductionCap, tier * config.trader.taxReductionPerTier);
}

/** Smuggler: patrol-scan −2pp/tier, capped (spec: −8pp — the smuggling spec §5 slot). */
export function smugglerScanReduction(config: RolesConfig, stats: Record<string, number>): number {
  const tier = roleTierFor(config.smuggler.thresholds, stats[ROLE_DRIVING_STATS.smuggler] ?? 0);
  return Math.min(config.smuggler.scanReductionCap, tier * config.smuggler.scanReductionPerTier);
}

/** Fighter: combat +1%/tier, capped (spec: +5%). Feeds CombatParticipant.roleCombatBonus. */
export function fighterCombatBonus(config: RolesConfig, stats: Record<string, number>): number {
  const tier = roleTierFor(config.fighter.thresholds, stats[ROLE_DRIVING_STATS.fighter] ?? 0);
  return Math.min(config.fighter.combatBonusCap, tier * config.fighter.combatBonusPerTier);
}

/** Explorer: warp turns −1/−1/−2/−2/−3 at tiers 1..5 (absolute, not cumulative). Never tesseract. */
export function explorerWarpDiscount(config: RolesConfig, stats: Record<string, number>): number {
  const tier = roleTierFor(config.explorer.thresholds, stats[ROLE_DRIVING_STATS.explorer] ?? 0);
  return tier === 0 ? 0 : (config.explorer.warpTurnDiscountByTier[tier - 1] ?? 0);
}
