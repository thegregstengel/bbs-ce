/**
 * Combat tuning — ported from v1 COMBAT_CONFIG (combat/CombatResolver.ts),
 * TUNE decision C2: math ports as-is; values become season config over time.
 * One deliberate change encoded here: PVP_IMMUNITY_DURATION_MS is 2 minutes
 * and the WRITE PATH must use this constant (v1's bug hardcoded 5s at the
 * write site — decision C2 confirmed 2 minutes was the intent).
 */
import { factionBenefit } from "../factions.js";

export const COMBAT_CONFIG = {
  DRIZZLE_MIN: 0.98,
  DRIZZLE_MAX: 1.02,

  BASE_POWER_FACTOR: 0.5,
  FIGHTER_SKIRMISH_BONUS: 0.3,

  TORPEDO_PENETRATION_PER_UNIT: 0.01,
  MAX_TORPEDO_PENETRATION: 0.5,

  SHIELD_REDUCTION_HALF_VALUE: 100,
  MAX_SHIELD_REDUCTION: 0.5,

  HAZARD_NEBULA_FIGHTER_PENALTY: 0.15,
  HAZARD_ASTEROID_ESCAPE_BONUS: 0.1,
  HAZARD_ASTEROID_TORPEDO_PENALTY: 0.1,
  HAZARD_RADIATION_SHIELD_PENALTY: 0.1,
  HAZARD_ION_STORM_TECH_PENALTY: 0.2,

  /** combat_ai (tech hub): fighter effectiveness multiplier bonus, both sides. */
  COMBAT_AI_FIGHTER_BONUS: 0.2,

  STEALTH_PLATING_ESCAPE_BONUS: 0.15,
  STEALTH_ABILITY_ESCAPE_BONUS: 0.1,
  STEALTH_FIRST_STRIKE_BONUS: 0.12,
  SENSORS_NEGATE_STEALTH: 0.06,

  BASE_ESCAPE_CHANCE: 0.25,
  ESCAPE_RATING_BONUS: 0.35,
  PRESSURE_PENALTY: 0.15,
  LAWFUL_REGION_BONUS: 0.05,
  MIN_ESCAPE_CHANCE: 0.05,
  MAX_ESCAPE_CHANCE: 0.85,

  FIGHTER_ATTRITION: 0.4,
  SHIELD_ATTRITION: 0.25,
  TORPEDO_BASE_CONSUMPTION: 0.2,
  TORPEDO_BATTLE_CONSUMPTION: 0.5,

  LOSER_MIN_LOSS_RATE: 0.5,

  WIN_PROB_MIN: 0.05,
  WIN_PROB_MAX: 0.95,

  /** Faction combat bonus cap (#1065 spec: +5% max). */
  FACTION_COMBAT_BONUS_CAP: 0.05,

  /** Post-combat PvP immunity — 2 minutes (C2: the constant was right). */
  PVP_IMMUNITY_DURATION_MS: 2 * 60 * 1000,

  /**
   * Hull spec §3.1: shield-overflow damage spills to hull at this multiplier —
   * fighting on depleted shields is punishing by design.
   */
  HULL_SPILL_MULTIPLIER: 1.5,

  /**
   * Hull spec §3.3: defeat loss rate for non-resolver losses (deliberate
   * ordnance attacks; also the default for CaptureConfig.defeatLossRate) —
   * fraction of fighters lost and of the defense pool taken as damage.
   */
  DEFEAT_LOSS_RATE: 0.75,

  /**
   * Alignment a DEFENDER earns for surviving/winning against a pirate
   * aggressor — NPC ambush or pirate player alike. Part of the lawful ramp:
   * defending the lanes is one of the few things a law-abiding trader does
   * that earns standing without going hunting.
   */
  SELF_DEFENSE_ALIGNMENT: 2,
} as const;

/**
 * Faction alignment combat bonus (#1065 / factions spec §4): THE one benefit
 * curve — the same tier table the service discount and factions.me report
 * (2/3/4/5% at |align| 500/600/750/900, capped at 5%). The earlier /100
 * approximation overpaid (5% at ±500) and disagreed with what the UI showed.
 */
export function factionCombatBonus(alignmentScore: number): number {
  return Math.min(COMBAT_CONFIG.FACTION_COMBAT_BONUS_CAP, factionBenefit(alignmentScore));
}
