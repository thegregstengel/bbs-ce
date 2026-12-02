/**
 * Tech hub — one-per-ship modules as catalog data (v1's static 8k-22k
 * catalog, rebuilt with every module WIRED to a real system; faction
 * exclusives per the factions spec §6).
 *
 * All five classic helper modules are included as dynamic bonuses computed
 * from the module flag at read time (never snapshot-at-purchase stat writes),
 * so uninstalling or changing hulls never leaves stale stats.
 *
 * Level gates are EARLY-GAME ON PURPOSE (owner ruling 2026-11-13). The module
 * `minLevel` values (5–15) were set when the ladder had 50 levels and were not
 * moved when the ladder was stretched to 100 and the progression gates were
 * re-spread. That is now the decision, not an oversight: the tech hub is
 * something a captain reaches in the first days of a season. Do not re-spread
 * these to match the progression gates without a new ruling — on a live
 * galaxy it would lock players out of modules they can buy today.
 */

export interface TechModuleRow {
  key: string;
  name: string;
  cost: number;
  minLevel: number;
  /** Faction exclusivity (alignment side at ±500). */
  factionLock?: "federation" | "pirate";
  description: string;
}

export interface TechhubCatalog {
  modules: TechModuleRow[];
}

export const DEFAULT_TECHHUB_CATALOG: TechhubCatalog = {
  modules: [
    { key: "cargo_compressors", name: "Cargo Compressors", cost: 8_000, minLevel: 5, description: "+20% cargo capacity" },
    { key: "shield_booster", name: "Shield Booster", cost: 10_000, minLevel: 6, description: "+15% max shields" },
    { key: "combat_ai", name: "Combat AI", cost: 15_000, minLevel: 10, description: "+20% fighter effectiveness in combat" },
    { key: "warp_optimizer", name: "Warp Optimizer", cost: 18_000, minLevel: 12, description: "Warp jumps cost 1 fewer turn (min 1)" },
    { key: "advanced_sensors", name: "Advanced Sensors", cost: 15_000, minLevel: 12, description: "Detect stealth attackers before they strike" },
    { key: "attack_systems", name: "Attack Systems", cost: 12_000, minLevel: 8, description: "+10% attack power in combat" },
    { key: "armor_plating", name: "Armor Plating", cost: 12_000, minLevel: 8, description: "+10% defense power in combat" },
    { key: "stealth_plating", name: "Stealth Plating", cost: 15_000, minLevel: 15, description: "−30pp on patrol contraband scans" },
    { key: "patrol_transponder", name: "Patrol Transponder", cost: 20_000, minLevel: 15, factionLock: "federation", description: "Federation patrols wave you through — no patrol encounters" },
    { key: "false_manifest", name: "False Manifest", cost: 20_000, minLevel: 15, factionLock: "pirate", description: "One failed contraband scan per day quietly rerolls" },
  ],
};

export function validateTechhubCatalog(catalog: TechhubCatalog): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  for (const m of catalog.modules) {
    if (keys.has(m.key)) errors.push(`techhub: duplicate ${m.key}`);
    keys.add(m.key);
    if (m.cost <= 0 || m.minLevel < 1) errors.push(`techhub ${m.key}: bad cost/level`);
  }
  return errors;
}

export function techModule(catalog: TechhubCatalog, key: string): TechModuleRow | null {
  return catalog.modules.find((m) => m.key === key) ?? null;
}

// ---------------------------------------------------------------------------
// Module effects — the ONE copy of every tech-module tuning number that is
// not combat-resolver math (those live in COMBAT_CONFIG, one-copy there).
// ---------------------------------------------------------------------------

export const TECHHUB_EFFECTS = {
  /** cargo_compressors: extra holds = floor(bonus × the hull's BASE holds). */
  CARGO_COMPRESSOR_HOLD_BONUS: 0.2,
  /** shield_booster: extra max shields = floor(bonus × the hull's BASE shields). */
  SHIELD_BOOSTER_SHIELD_BONUS: 0.15,
  /** warp_optimizer: warp jumps cost this many fewer turns (floored at 1; never tesseract). */
  WARP_OPTIMIZER_TURN_DISCOUNT: 1,
} as const;

/**
 * #380 second module slot (luxury catalog): the modules a hull's extra slot
 * can carry a SECOND copy of — the stat-scaled ones, whose bonus is a
 * well-defined fraction that simply stacks once more. Flag-style modules
 * (warp optimizer, transponder, sensors…) have nothing to double, and the
 * combat-math modules stay single so PvP balance is untouched.
 */
export const SECOND_SLOT_MODULES = ["cargo_compressors", "shield_booster"] as const;
export type SecondSlotModule = (typeof SECOND_SLOT_MODULES)[number];

export function isSecondSlotModule(key: string): key is SecondSlotModule {
  return (SECOND_SLOT_MODULES as readonly string[]).includes(key);
}

/**
 * Fitted copies of a module: 1 when installed, 2 when the hull's second slot
 * (`ShipTech.extraModule`) carries it too. The slot never counts on its own —
 * a second copy of a module that is not fitted is nothing.
 */
export function moduleCopies(
  modules: Record<string, boolean> | undefined,
  key: string,
  extraModule?: string | null
): number {
  if (!modules?.[key]) return 0;
  return extraModule === key && isSecondSlotModule(key) ? 2 : 1;
}

/** Extra holds from cargo_compressors — dynamic, from the flag at read time. */
export function techHoldBonus(
  baseHolds: number,
  modules: Record<string, boolean> | undefined,
  extraModule?: string | null
): number {
  return moduleCopies(modules, "cargo_compressors", extraModule) * Math.floor(baseHolds * TECHHUB_EFFECTS.CARGO_COMPRESSOR_HOLD_BONUS);
}

/** Extra max shields from shield_booster — dynamic, from the flag at read time. */
export function techShieldBonus(
  baseShields: number,
  modules: Record<string, boolean> | undefined,
  extraModule?: string | null
): number {
  return moduleCopies(modules, "shield_booster", extraModule) * Math.floor(baseShields * TECHHUB_EFFECTS.SHIELD_BOOSTER_SHIELD_BONUS);
}
