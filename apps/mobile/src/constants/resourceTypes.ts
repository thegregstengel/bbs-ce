/**
 * resourceTypes — Single source of truth for combat stats and cargo commodities.
 *
 * Mirrors functions/src/types/resourceTypes.ts for the frontend.
 * Use these constants in any UI loop, display, or type guard instead
 * of hardcoding ['fuel', 'organics', 'equipment'] or similar.
 */

// ── Ship combat stats ────────────────────────────────────────────────
export const COMBAT_STATS = ["fighters", "shields", "torps"] as const;
export type CombatStat = (typeof COMBAT_STATS)[number];

// ── Combat stat role and identity ────────────────────────────────────

export type CombatRole = "attack" | "defense";

// ── Capacity upgrade tiers (holds-style milestone ladder) ────────────
// Fighters, torpedoes, and shields upgrade through 5 named tiers instead
// of the old +1-per-purchase exponential curve (issue #829). Gains are
// fractions of the ship class's BASE stat; costs are multiples of
// shipClass.baseCosts[stat]. Mirror of the backend tables — the backend
// (COMBAT_STAT_CONFIG in functions/src/types/resourceTypes.ts) is
// authoritative; these exist for display and previews only.
//
// Tier shape (shared by all three stats):
//   tier 1: +25% of base @ baseCost×8
//   tier 2: +20% of base @ baseCost×16
//   tier 3: +15% of base @ baseCost×24
//   tier 4: +10% of base @ baseCost×32
//   tier 5: +10% of base @ baseCost×40   (flattened #366; the wire ladder carries real costs)
// Total: +80% of base across all 5 tiers.

export interface CombatUpgradeTierDef {
  tier: number;
  name: string;
  /** Fraction of base stat gained at this tier */
  baseFraction: number;
  /** Running fraction of base stat through this tier (rounding anchor) */
  cumulativeFraction: number;
  /** Multiplier on shipClass.baseCosts[stat] */
  costMultiplier: number;
}

const COMBAT_TIER_SHAPE = [
  { tier: 1, baseFraction: 0.25, cumulativeFraction: 0.25, costMultiplier: 8 },
  { tier: 2, baseFraction: 0.20, cumulativeFraction: 0.45, costMultiplier: 16 },
  { tier: 3, baseFraction: 0.15, cumulativeFraction: 0.60, costMultiplier: 24 },
  { tier: 4, baseFraction: 0.10, cumulativeFraction: 0.70, costMultiplier: 32 },
  { tier: 5, baseFraction: 0.10, cumulativeFraction: 0.80, costMultiplier: 40 },
] as const;

export const COMBAT_UPGRADE_TIER_COUNT = COMBAT_TIER_SHAPE.length;

function makeUpgradeTiers(
  names: [string, string, string, string, string]
): CombatUpgradeTierDef[] {
  return COMBAT_TIER_SHAPE.map((shape, i) => ({ ...shape, name: names[i] }));
}

/**
 * Total bonus units granted through `tier` (inclusive) for a given base
 * stat. Rounded on the CUMULATIVE fraction so per-tier gains never drift.
 */
export function cumulativeTierBonus(
  baseStat: number,
  tiers: CombatUpgradeTierDef[],
  tier: number
): number {
  if (tier <= 0) return 0;
  const idx = Math.min(tier, tiers.length) - 1;
  return Math.floor(baseStat * tiers[idx].cumulativeFraction);
}

/** Units gained by purchasing exactly `tier`. */
export function tierBonusGain(
  baseStat: number,
  tiers: CombatUpgradeTierDef[],
  tier: number
): number {
  return (
    cumulativeTierBonus(baseStat, tiers, tier) -
    cumulativeTierBonus(baseStat, tiers, tier - 1)
  );
}

export interface CombatStatMeta {
  field: CombatStat;
  resolverKey: string;
  label: string;
  role: CombatRole;
  attackWeight: number;
  defenseWeight: number;
  repairable: boolean;
  purchasable: boolean;
  unitPrice: number;
  /** Firestore field on the ship doc storing the purchased tier (0–5) */
  tierField: string;
  /** Holds-style capacity upgrade ladder for this stat */
  upgradeTiers: CombatUpgradeTierDef[];
}

export const COMBAT_STAT_CONFIG: Record<CombatStat, CombatStatMeta> = {
  shields: {
    field: "shields",
    resolverKey: "shields",
    label: "Shields",
    role: "defense",
    attackWeight: 0,
    defenseWeight: 3.0,
    repairable: true,
    purchasable: false,
    unitPrice: 0,
    tierField: "shieldTier",
    upgradeTiers: makeUpgradeTiers([
      "Capacitor Bank",
      "Redundant Emitters",
      "Hardened Projectors",
      "Military-Grade Array",
      "Aegis Overhaul",
    ]),
  },
  fighters: {
    field: "fighters",
    resolverKey: "fighters",
    label: "Fighters",
    role: "attack",
    attackWeight: 2.0,
    defenseWeight: 0,
    repairable: false,
    purchasable: true,
    unitPrice: 75,
    tierField: "fighterTier",
    upgradeTiers: makeUpgradeTiers([
      "Hangar Expansion",
      "Drone Bay Annex",
      "Squadron Quarters",
      "Carrier Conversion",
      "Full Flight Deck",
    ]),
  },
  torps: {
    field: "torps",
    resolverKey: "torpedoes",
    label: "Torpedoes",
    role: "attack",
    attackWeight: 5.0,
    defenseWeight: 0,
    repairable: false,
    purchasable: true,
    unitPrice: 150,
    tierField: "torpTier",
    upgradeTiers: makeUpgradeTiers([
      "Auxiliary Magazine",
      "Reinforced Racks",
      "Extended Launch Tubes",
      "Ordnance Bay Overhaul",
      "Maximum Payload Refit",
    ]),
  },
};

/** Stats restored by ship repair */
export const REPAIRABLE_STATS = COMBAT_STATS.filter(s => COMBAT_STAT_CONFIG[s].repairable);

/** Stats purchasable at starport bays */
export const PURCHASABLE_STATS = COMBAT_STATS.filter(s => COMBAT_STAT_CONFIG[s].purchasable);

/** Stats that contribute to attack power */
export const ATTACK_STATS = COMBAT_STATS.filter(s => COMBAT_STAT_CONFIG[s].role === "attack");

/** Stats that contribute to defense power */
export const DEFENSE_STATS = COMBAT_STATS.filter(s => COMBAT_STAT_CONFIG[s].role === "defense");

// ── Cargo commodities ────────────────────────────────────────────────
export const CARGO_COMMODITIES = ["fuel", "organics", "equipment"] as const;
export type CargoCommodity = (typeof CARGO_COMMODITIES)[number];

// ── Display labels ───────────────────────────────────────────────────
export const COMBAT_STAT_LABELS: Record<string, string> = {
  fighters: "fighters",
  shields: "shields",
  torpedoes: "torpedoes",
  torps: "torpedoes",
  /** BBS2 hull damage model — hull is display-only here (no purchase ladder). */
  hull: "hull",
};

export const CARGO_COMMODITY_LABELS: Record<CargoCommodity, string> = {
  fuel: "fuel",
  organics: "organics",
  equipment: "equipment",
};
