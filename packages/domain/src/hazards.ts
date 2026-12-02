/**
 * Sector hazard entry damage — the arrival hook v1 ran in nav/hazardEffects.ts
 * (#1157: EVERY arrival path applies hazards identically). Numbers are config
 * (`hazard_damage` in game_config) so they tune from the console without a
 * deploy; the defaults below are v1-matched.
 *
 * Rolls are PROBABILITY-based per hazard type. Arriving in a hazard sector
 * (move, warp destination, tesseract destination) rolls the full trigger
 * chance; warping THROUGH a hazard sector rolls at the reduced
 * `warpTransitChanceMultiplier` chance. Wormhole transit is exempt entirely
 * (wormholes bypass everything).
 */

export interface HazardTypeConfig {
  /** Percent chance the hazard bites on arrival (v1: asteroid 20, radiation 100). */
  triggerChancePct: number;
  /** Inclusive shield-damage roll range when triggered. */
  damageMin: number;
  damageMax: number;
  /** Report tag when the hazard triggers (v1 hazardEffects vocabulary). */
  effect: string;
}

export interface HazardDamageConfig {
  types: Record<string, HazardTypeConfig>;
  /**
   * Chance multiplier for hazard sectors a warp passes THROUGH (not the
   * destination): you're moving too fast to take the full brunt, but not
   * fast enough to be safe. Damage on a hit is unchanged.
   */
  warpTransitChanceMultiplier: number;
}

/**
 * v1-matched type defaults (legacy functions/src/nav/hazardEffects.ts):
 * asteroid 20% of 10–20, radiation always 25, minefield 40% of 40–60.
 * ion_storm / nebula deal no arrival damage — they report their (wired
 * elsewhere) combat/sensor effects. `minefield` is not emitted by the
 * current hazards pass but stays configured for world patches / drift.
 * warpTransitChanceMultiplier is new in BBS2 (v1 rolled hops at full
 * chance): pass-through rolls at a quarter of the arrival chance.
 */
export const DEFAULT_HAZARD_DAMAGE_CONFIG: HazardDamageConfig = {
  types: {
    asteroid_field: { triggerChancePct: 20, damageMin: 10, damageMax: 20, effect: "shield_damage" },
    radiation_zone: { triggerChancePct: 100, damageMin: 25, damageMax: 25, effect: "shield_damage" },
    minefield: { triggerChancePct: 40, damageMin: 40, damageMax: 60, effect: "explosion" },
    ion_storm: { triggerChancePct: 100, damageMin: 0, damageMax: 0, effect: "system_disruption" },
    nebula: { triggerChancePct: 100, damageMin: 0, damageMax: 0, effect: "sensor_interference" },
  },
  warpTransitChanceMultiplier: 0.25,
};

export function validateHazardDamageConfig(config: HazardDamageConfig): string[] {
  const errors: string[] = [];
  if (!config?.types || typeof config.types !== "object" || Object.keys(config.types).length === 0) {
    return ["hazard_damage: types map is missing or empty"];
  }
  for (const [type, row] of Object.entries(config.types)) {
    if (!Number.isFinite(row.triggerChancePct) || row.triggerChancePct < 0 || row.triggerChancePct > 100) {
      errors.push(`hazard_damage ${type}: triggerChancePct must be 0–100`);
    }
    if (!Number.isFinite(row.damageMin) || row.damageMin < 0) errors.push(`hazard_damage ${type}: damageMin must be >= 0`);
    if (!Number.isFinite(row.damageMax) || row.damageMax < row.damageMin) {
      errors.push(`hazard_damage ${type}: damageMax must be >= damageMin`);
    }
    if (typeof row.effect !== "string" || row.effect.length === 0) errors.push(`hazard_damage ${type}: effect is required`);
  }
  if (
    !Number.isFinite(config.warpTransitChanceMultiplier) ||
    config.warpTransitChanceMultiplier < 0 ||
    config.warpTransitChanceMultiplier > 1
  ) {
    errors.push("hazard_damage: warpTransitChanceMultiplier must be 0–1");
  }
  return errors;
}

export interface HazardEffectRoll {
  hazardType: string;
  /** Config effect when triggered, "avoided" when the trigger roll missed. */
  effect: string;
  damage: number;
}

/**
 * Roll one sector's hazard effects (v1 applySectorHazards, pure edition).
 * RNG draws per hazard: one trigger roll, then one damage roll when the
 * triggered type has a damage range. `chanceMultiplier` scales the trigger
 * chance (warp pass-through: config.warpTransitChanceMultiplier; arrival: 1).
 * Types absent from the config are skipped (a world patch can land a new
 * hazard before its tuning row).
 */
export function rollHazardDamage(
  config: HazardDamageConfig,
  hazardTypes: string[],
  rng: () => number,
  chanceMultiplier = 1
): HazardEffectRoll[] {
  const out: HazardEffectRoll[] = [];
  for (const hazardType of hazardTypes) {
    const row = config.types[hazardType];
    if (!row) continue;
    if (rng() * 100 >= row.triggerChancePct * chanceMultiplier) {
      out.push({ hazardType, effect: "avoided", damage: 0 });
      continue;
    }
    const damage = row.damageMax > 0 ? row.damageMin + Math.floor(rng() * (row.damageMax - row.damageMin + 1)) : 0;
    out.push({ hazardType, effect: row.effect, damage });
  }
  return out;
}
