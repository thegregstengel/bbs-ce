/**
 * Combat resolver — faithful port of v1 `combat/CombatResolver.ts` (TUNE
 * decision C2: math unchanged), made GENUINELY pure:
 *   - RNG is injected (v1 embedded Math.random — combat is now deterministic
 *     under test and replayable from a seed).
 *   - No clocks, no ids, no Firestore types — the service layer stamps those.
 *   - Regions use the canonical DB vocabulary (design B1).
 *   - Ship abilities arrive as data on the participant (catalog-driven, C1:
 *     tier-5 abilities WIRED); NPC loot arrives as an injectable provider.
 */
import { COMBAT_STAT_CONFIG, type Region, type FactionAlignment, type Commodity } from "../resources.js";
import { COMBAT_CONFIG, factionCombatBonus } from "./config.js";
import { applyDamageWithHullSpill } from "./damage.js";

/** Uniform [0,1) random source — inject a seeded generator in tests. */
export type Rng = () => number;

export interface ShipRole {
  offense: number;
  defense: number;
  escapeRating: number;
  basePower: number;
  lootFactor: { credits: number; cargo: number };
  creditCap: number;
}

/** Wired special abilities (C1): value is the fractional bonus. */
export type SpecialAbility =
  | { type: "combat_bonus"; value: number }
  | { type: "versatility_bonus"; value: number }
  | { type: "region_defense_bonus"; value: number }
  | { type: "retreat_chance_bonus"; value: number }
  | { type: "stealth"; value: number }
  | { type: "loot_bonus"; value: number }
  | { type: "cargo_loot_bonus"; value: number }
  | { type: "defense_bonus"; value: number }
  | { type: "sensor_edge"; value: number }
  // FSS Writ (#383): counts as a sensor edge vs stealth AND defends at +value
  // (mapAbility fills value from COUNCIL_WRIT_DEFENSE_BONUS).
  | { type: "council_writ"; value: number };

export interface CombatParticipant {
  id: string;
  alignment: FactionAlignment;
  xpTier: number; // hull tier 1–7 (multiplier caps at +20%)
  region: Region;
  fighters: number;
  shields: number;
  torpedoes: number;
  /** Current hull (hull spec §3.2). NPCs carry 0 — they die on any loss regardless. */
  hull: number;
  role: ShipRole;
  specialAbility?: SpecialAbility;
  isPlayer: boolean;
  alignmentScore?: number; // ±1000, players only
  roleCombatBonus?: number; // fighter-branch perk fraction, players only
  /**
   * Mercenary retinue fraction (mercenaries spec §2). PvE ONLY — and that is
   * enforced STRUCTURALLY, not here: the participant builders attach it only
   * at NPC-opponent call sites, so no PvP or siege path can reach this slot.
   * Kept separate from `roleCombatBonus` so the doctrine-closed benefit curve
   * (faction + fighter role + hull ability) stays visibly closed.
   */
  retinueBonus?: number;
  techUpgrades?: Record<string, boolean>;
  credits?: number;
  cargo?: Record<Commodity, number>;
}

export interface HazardFlags {
  nebula: boolean;
  asteroid: boolean;
  radiation: boolean;
  ionStorm: boolean;
}

export interface StatBlock {
  fighters: number;
  shields: number;
  torpedoes: number;
  hull: number;
}

export interface CombatEffects {
  loot: { credits: number; cargo: Record<Commodity, number> };
  /** Post-spill losses, participant-view (hull spec §3.2). */
  attrition: { attacker: StatBlock; defender: StatBlock };
  /**
   * Raw shield-directed damage per side (pre-spill). Repos apply THIS number
   * to the DB row through applyDamageWithHullSpill — the row is the truth the
   * spill lands on; fleet combat redistributes this number across members.
   */
  damage: { attacker: number; defender: number };
  /** Participant-view hull-hit-0 flags; the DB row application is authoritative. */
  destroyed: { attacker: boolean; defender: boolean };
  alignment: { attackerDelta: number; defenderDelta: number; reason: string };
  reputation: { attackerGain: number; defenderGain: number };
}

export interface CombatResult {
  winner: "attacker" | "defender" | "escape";
  preCombat: { attacker: StatBlock; defender: StatBlock };
  calculations: {
    attackerPower: number;
    defenderPower: number;
    winProbability: number;
    retreatAttempted: boolean;
    retreatChance?: number;
    retreatSucceeded: boolean;
  };
  effects: CombatEffects;
  region: Region;
}

/** NPC loot provider — content tables live with the caller/catalog. */
export type NpcLootFn = (
  npcAlignment: FactionAlignment,
  region: Region,
  tier: number
) => { credits: number; cargo: Record<Commodity, number> };

/** Default NPC loot: v1's documented shape (pirates richest, patrols drop nothing). */
export const defaultNpcLoot: NpcLootFn = (alignment, _region, tier) => {
  if (alignment === "federation") return { credits: 0, cargo: {} }; // patrols drop nothing
  const base = alignment === "pirate" ? 900 : 600;
  const mult = 0.75 + tier * 0.2; // T1 0.95 … T5 1.75
  return { credits: Math.floor(base * tier * mult), cargo: {} };
};

export function resolveHazardFlags(sectorHazards: string[]): HazardFlags {
  const set = new Set(sectorHazards.map((h) => h.toLowerCase()));
  return {
    nebula: set.has("nebula") || set.has("cosmic_nebula"),
    asteroid: set.has("asteroid_field") || set.has("asteroid"),
    radiation: set.has("radiation_zone") || set.has("radiation"),
    ionStorm: set.has("ion_storm"),
  };
}

function abilityMultipliers(
  p: CombatParticipant,
  side: "attacker" | "defender",
  region: Region
): { damage: number; defense: number } {
  const a = p.specialAbility;
  if (!a) return { damage: 1, defense: 1 };
  switch (a.type) {
    case "combat_bonus":
      return side === "attacker" ? { damage: 1 + a.value, defense: 1 } : { damage: 1, defense: 1 + a.value };
    case "versatility_bonus":
      return { damage: 1 + a.value, defense: 1 + a.value };
    case "region_defense_bonus": {
      const inFed = region === "fed_core" || region === "fed_space";
      return side === "defender" && inFed ? { damage: 1, defense: 1 + a.value } : { damage: 1, defense: 1 };
    }
    case "defense_bonus":
    case "council_writ":
      return side === "defender" ? { damage: 1, defense: 1 + a.value } : { damage: 1, defense: 1 };
    default:
      return { damage: 1, defense: 1 };
  }
}

function regionMultiplier(p: CombatParticipant, side: "attacker" | "defender", region: Region): number {
  let bonus = 0;
  switch (region) {
    case "fed_core":
      if (p.alignment === "federation" && side === "defender") bonus = 0.1;
      break;
    case "fed_space":
      if (p.alignment === "federation" && side === "defender") bonus = 0.05;
      break;
    case "middle":
      if (side === "attacker") bonus = 0.02;
      break;
    case "outer":
      if (side === "attacker") bonus = 0.05;
      break;
    case "outer_rim":
      if (p.alignment === "pirate") bonus = 0.1;
      break;
  }
  return 1 + bonus;
}

function xpMultiplier(p: CombatParticipant): number {
  const tierBonus = (p.xpTier - 1) * 0.04;
  return Math.max(0.95, Math.min(1.2, 1 + tierBonus));
}

function commonMultipliers(p: CombatParticipant, side: "attacker" | "defender", region: Region): number {
  return (
    regionMultiplier(p, side, region) *
    xpMultiplier(p) *
    (1 + factionCombatBonus(p.alignmentScore ?? 0)) *
    (1 + (p.roleCombatBonus ?? 0)) *
    (1 + (p.retinueBonus ?? 0))
  );
}

/** combat_ai (tech hub): fighter-effectiveness multiplier, ion-storm-degraded like all tech. */
function combatAiFighterMultiplier(tech: Record<string, boolean>, hz: HazardFlags): number {
  let bonus = tech["combat_ai"] ? COMBAT_CONFIG.COMBAT_AI_FIGHTER_BONUS : 0;
  if (hz.ionStorm) bonus *= 1 - COMBAT_CONFIG.HAZARD_ION_STORM_TECH_PENALTY;
  return 1 + bonus;
}

export function calculateAttackPower(p: CombatParticipant, region: Region, hz: HazardFlags): number {
  const tech = p.techUpgrades ?? {};
  let raw = p.role.basePower * COMBAT_CONFIG.BASE_POWER_FACTOR;
  let fighterWeight: number = COMBAT_STAT_CONFIG.fighters.attackWeight;
  if (hz.nebula) fighterWeight *= 1 - COMBAT_CONFIG.HAZARD_NEBULA_FIGHTER_PENALTY;
  fighterWeight *= combatAiFighterMultiplier(tech, hz);
  raw += fighterWeight * p.fighters;
  raw += COMBAT_STAT_CONFIG.shields.attackWeight * p.shields;
  raw += COMBAT_STAT_CONFIG.torps.attackWeight * p.torpedoes;

  let attackBonus = tech["attack_systems"] ? 0.1 : 0;
  if (hz.ionStorm) attackBonus *= 1 - COMBAT_CONFIG.HAZARD_ION_STORM_TECH_PENALTY;

  const power =
    raw * (p.role.offense + attackBonus) * commonMultipliers(p, "attacker", region) *
    abilityMultipliers(p, "attacker", region).damage;
  return Math.max(1, power);
}

export function calculateDefensePower(p: CombatParticipant, region: Region, hz: HazardFlags): number {
  const tech = p.techUpgrades ?? {};
  let raw = p.role.basePower * COMBAT_CONFIG.BASE_POWER_FACTOR;
  raw += COMBAT_STAT_CONFIG.fighters.defenseWeight * combatAiFighterMultiplier(tech, hz) * p.fighters;
  let shieldWeight: number = COMBAT_STAT_CONFIG.shields.defenseWeight;
  if (hz.radiation) shieldWeight *= 1 - COMBAT_CONFIG.HAZARD_RADIATION_SHIELD_PENALTY;
  raw += shieldWeight * p.shields;
  raw += COMBAT_STAT_CONFIG.torps.defenseWeight * p.torpedoes;

  let defenseBonus = tech["armor_plating"] ? 0.1 : 0;
  if (hz.ionStorm) defenseBonus *= 1 - COMBAT_CONFIG.HAZARD_ION_STORM_TECH_PENALTY;

  const power =
    raw * (p.role.defense + defenseBonus) * commonMultipliers(p, "defender", region) *
    abilityMultipliers(p, "defender", region).defense;
  return Math.max(1, power);
}

export function calculateRetreatChance(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  region: Region,
  hz: HazardFlags
): number {
  const totalFighters = attacker.fighters + defender.fighters + 1e-6;
  const pressure = Math.min(1, attacker.fighters / totalFighters);

  let chance =
    COMBAT_CONFIG.BASE_ESCAPE_CHANCE +
    COMBAT_CONFIG.ESCAPE_RATING_BONUS * defender.role.escapeRating -
    COMBAT_CONFIG.PRESSURE_PENALTY * pressure;

  if (region === "fed_core" || region === "fed_space") chance += COMBAT_CONFIG.LAWFUL_REGION_BONUS;
  if (defender.specialAbility?.type === "retreat_chance_bonus") chance += defender.specialAbility.value;
  if (defender.specialAbility?.type === "stealth") chance += COMBAT_CONFIG.STEALTH_ABILITY_ESCAPE_BONUS;
  if (defender.techUpgrades?.["stealth_plating"]) chance += COMBAT_CONFIG.STEALTH_PLATING_ESCAPE_BONUS;
  if (hz.asteroid) chance += COMBAT_CONFIG.HAZARD_ASTEROID_ESCAPE_BONUS;

  return Math.max(COMBAT_CONFIG.MIN_ESCAPE_CHANCE, Math.min(COMBAT_CONFIG.MAX_ESCAPE_CHANCE, chance));
}

const NO_LOSS: CombatEffects = {
  loot: { credits: 0, cargo: {} },
  attrition: {
    attacker: { fighters: 0, shields: 0, torpedoes: 0, hull: 0 },
    defender: { fighters: 0, shields: 0, torpedoes: 0, hull: 0 },
  },
  damage: { attacker: 0, defender: 0 },
  destroyed: { attacker: false, defender: false },
  alignment: { attackerDelta: 0, defenderDelta: 0, reason: "Combat avoided by retreat" },
  reputation: { attackerGain: 0, defenderGain: 0 },
};

export interface ResolveOptions {
  allowRetreat?: boolean;
  sectorHazards?: string[];
  rng?: Rng;
  npcLoot?: NpcLootFn;
}

/**
 * Raw attack/defense powers with torpedo shield penetration applied — the
 * deterministic half of the fight, shared by `resolveCombat` (which then
 * drizzles them) and `previewWinProbability` (which does not).
 */
function combatPowers(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  region: Region,
  hz: HazardFlags
): { attackerPower: number; defenderPower: number } {
  const attackerPower = calculateAttackPower(attacker, region, hz);
  let defenderPower = calculateDefensePower(defender, region, hz);

  // Torpedo shield penetration (reduced in asteroid fields).
  let penRate: number = COMBAT_CONFIG.TORPEDO_PENETRATION_PER_UNIT;
  if (hz.asteroid) penRate *= 1 - COMBAT_CONFIG.HAZARD_ASTEROID_TORPEDO_PENALTY;
  const penetration = Math.min(COMBAT_CONFIG.MAX_TORPEDO_PENETRATION, attacker.torpedoes * penRate);
  if (penetration > 0) {
    const shieldContribution = COMBAT_STAT_CONFIG.shields.defenseWeight * defender.shields;
    defenderPower = Math.max(1, defenderPower - shieldContribution * penetration);
  }
  return { attackerPower, defenderPower };
}

/**
 * THE win-probability formula: power ratio + fighter skirmish + stealth first
 * strike, clamped. One copy — `resolveCombat` feeds it drizzled powers, the
 * preview feeds it undrizzled ones.
 */
function winProbabilityFrom(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  attackerPower: number,
  defenderPower: number
): number {
  let winProbability = attackerPower / (attackerPower + defenderPower);

  // Fighter skirmish phase.
  const totalFighters = attacker.fighters + defender.fighters + 1;
  winProbability += (attacker.fighters / totalFighters - 0.5) * COMBAT_CONFIG.FIGHTER_SKIRMISH_BONUS;

  // Stealth first strike (sensors partially negate; the patrol line's
  // sensor_edge signature ability counts as advanced sensors).
  const attackerStealth = attacker.techUpgrades?.["stealth_plating"] || attacker.specialAbility?.type === "stealth";
  if (attackerStealth) {
    let bonus: number = COMBAT_CONFIG.STEALTH_FIRST_STRIKE_BONUS;
    const sensorHull = defender.specialAbility?.type === "sensor_edge" || defender.specialAbility?.type === "council_writ";
    if (defender.techUpgrades?.["advanced_sensors"] || sensorHull) {
      bonus -= COMBAT_CONFIG.SENSORS_NEGATE_STEALTH;
    }
    winProbability += Math.max(0, bonus);
  }

  return Math.max(COMBAT_CONFIG.WIN_PROB_MIN, Math.min(COMBAT_CONFIG.WIN_PROB_MAX, winProbability));
}

/**
 * Deterministic odds preview — the SAME formula the fight uses, minus the
 * per-fight drizzle (whose two draws are symmetric, so the expectation is
 * unchanged). Used by the trader shakedown's yield roll (mercenaries &
 * trader-interactions spec §5.1) and safe for any UI that wants odds without
 * consuming an RNG draw.
 */
export function previewWinProbability(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  opts: { sectorHazards?: string[] } = {}
): number {
  const region = attacker.region;
  const hz = resolveHazardFlags(opts.sectorHazards ?? []);
  const { attackerPower, defenderPower } = combatPowers(attacker, defender, region, hz);
  return winProbabilityFrom(attacker, defender, attackerPower, defenderPower);
}

export function resolveCombat(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  opts: ResolveOptions = {}
): CombatResult {
  const { allowRetreat = true, sectorHazards = [], rng = Math.random, npcLoot = defaultNpcLoot } = opts;
  const region = attacker.region;
  const hz = resolveHazardFlags(sectorHazards);

  const preCombat = {
    attacker: { fighters: attacker.fighters, shields: attacker.shields, torpedoes: attacker.torpedoes, hull: attacker.hull },
    defender: { fighters: defender.fighters, shields: defender.shields, torpedoes: defender.torpedoes, hull: defender.hull },
  };

  let retreatAttempted = false;
  let retreatChance = 0;
  let retreatSucceeded = false;
  if (allowRetreat && defender.isPlayer) {
    retreatAttempted = true;
    retreatChance = calculateRetreatChance(attacker, defender, region, hz);
    retreatSucceeded = rng() < retreatChance;
    if (retreatSucceeded) {
      return {
        winner: "escape",
        preCombat,
        calculations: {
          attackerPower: 0,
          defenderPower: 0,
          winProbability: 0,
          retreatAttempted,
          retreatChance,
          retreatSucceeded,
        },
        effects: structuredClone(NO_LOSS),
        region,
      };
    }
  }

  const { attackerPower, defenderPower } = combatPowers(attacker, defender, region, hz);

  const drizzle = () => COMBAT_CONFIG.DRIZZLE_MIN + rng() * (COMBAT_CONFIG.DRIZZLE_MAX - COMBAT_CONFIG.DRIZZLE_MIN);
  const finalAttackerPower = attackerPower * drizzle();
  const finalDefenderPower = defenderPower * drizzle();

  const winProbability = winProbabilityFrom(attacker, defender, finalAttackerPower, finalDefenderPower);

  const winner: "attacker" | "defender" = rng() < winProbability ? "attacker" : "defender";
  const effects = calculateEffects(attacker, defender, winner, winProbability, npcLoot);

  return {
    winner,
    preCombat,
    calculations: {
      attackerPower: finalAttackerPower,
      defenderPower: finalDefenderPower,
      winProbability,
      retreatAttempted,
      retreatChance,
      retreatSucceeded,
    },
    effects,
    region,
  };
}

function calculateEffects(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  winner: "attacker" | "defender",
  winProbability: number,
  npcLoot: NpcLootFn
): CombatEffects {
  const winnerData = winner === "attacker" ? attacker : defender;
  const loserData = winner === "attacker" ? defender : attacker;

  const attrition = winner === "attacker" ? 1 - winProbability : winProbability;

  const shieldRatio = winnerData.shields / (winnerData.shields + COMBAT_CONFIG.SHIELD_REDUCTION_HALF_VALUE);
  const shieldDamageReduction = 1 - shieldRatio * COMBAT_CONFIG.MAX_SHIELD_REDUCTION;
  const effectiveAttrition = attrition * shieldDamageReduction;

  // Hull spec §3.2: shield losses become shield-directed DAMAGE computed
  // against the defense pool (shields + hull), applied through the spill
  // primitive — healthy shields absorb it; overflow spills to hull ×1.5.
  const winnerDamage = Math.floor(
    (winnerData.shields + winnerData.hull) * effectiveAttrition * COMBAT_CONFIG.SHIELD_ATTRITION
  );
  const winnerSpill = applyDamageWithHullSpill(winnerData, winnerDamage);
  const winnerAttrition: StatBlock = {
    fighters: Math.floor(winnerData.fighters * effectiveAttrition * COMBAT_CONFIG.FIGHTER_ATTRITION),
    shields: winnerSpill.shieldLoss,
    torpedoes: Math.floor(
      winnerData.torpedoes *
        (COMBAT_CONFIG.TORPEDO_BASE_CONSUMPTION + COMBAT_CONFIG.TORPEDO_BATTLE_CONSUMPTION * effectiveAttrition)
    ),
    hull: winnerSpill.hullLoss,
  };

  const dominance = 1 - attrition;
  const loserLossRate = COMBAT_CONFIG.LOSER_MIN_LOSS_RATE + (1 - COMBAT_CONFIG.LOSER_MIN_LOSS_RATE) * dominance;
  const loserShieldRatio = loserData.shields / (loserData.shields + COMBAT_CONFIG.SHIELD_REDUCTION_HALF_VALUE);
  const effectiveLoserLossRate = loserLossRate * (1 - loserShieldRatio * COMBAT_CONFIG.MAX_SHIELD_REDUCTION);

  // max(1): a real fight always deals ≥1 damage — a ground-down ship cannot
  // asymptote at hull 1 forever (hull spec §3.2).
  const loserDamage = Math.max(1, Math.floor((loserData.shields + loserData.hull) * effectiveLoserLossRate));
  const loserSpill = applyDamageWithHullSpill(loserData, loserDamage);
  const loserAttrition: StatBlock = {
    fighters: Math.floor(loserData.fighters * effectiveLoserLossRate),
    shields: loserSpill.shieldLoss,
    torpedoes: Math.floor(loserData.torpedoes * effectiveLoserLossRate),
    hull: loserSpill.hullLoss,
  };

  const attackerWon = winner === "attacker";
  return {
    loot: calculateLoot(winnerData, loserData, npcLoot),
    attrition: {
      attacker: attackerWon ? winnerAttrition : loserAttrition,
      defender: !attackerWon ? winnerAttrition : loserAttrition,
    },
    damage: {
      attacker: attackerWon ? winnerDamage : loserDamage,
      defender: !attackerWon ? winnerDamage : loserDamage,
    },
    destroyed: {
      attacker: attackerWon ? winnerSpill.destroyed : loserSpill.destroyed,
      defender: !attackerWon ? winnerSpill.destroyed : loserSpill.destroyed,
    },
    alignment: calculateAlignmentChanges(attacker, defender, winner),
    reputation: calculateReputationChanges(winProbability, defender.xpTier, attacker.xpTier),
  };
}

function calculateLoot(
  winner: CombatParticipant,
  loser: CombatParticipant,
  npcLoot: NpcLootFn
): CombatEffects["loot"] {
  if (!loser.isPlayer) {
    return npcLoot(loser.alignment, loser.region, loser.xpTier);
  }

  const loot: CombatEffects["loot"] = { credits: 0, cargo: {} };
  if (loser.credits && loser.credits > 0) {
    loot.credits = Math.floor(Math.min(winner.role.creditCap, loser.credits * winner.role.lootFactor.credits));
  }

  const cargo = loser.cargo ?? {};
  const commodities = Object.keys(cargo);
  const totalCargo = commodities.reduce((s, c) => s + (cargo[c] ?? 0), 0);
  if (totalCargo > 0) {
    let cargoFactor: number = winner.role.lootFactor.cargo;
    if (winner.specialAbility?.type === "cargo_loot_bonus") cargoFactor += winner.specialAbility.value;
    if (winner.specialAbility?.type === "loot_bonus") cargoFactor += winner.specialAbility.value;
    const maxSteal = Math.floor(totalCargo * cargoFactor);
    for (const c of commodities) {
      const units = cargo[c] ?? 0;
      loot.cargo[c] = Math.min(Math.floor((maxSteal * units) / totalCargo), units);
    }
  }
  return loot;
}

function calculateAlignmentChanges(
  attacker: CombatParticipant,
  defender: CombatParticipant,
  winner: "attacker" | "defender"
): CombatEffects["alignment"] {
  let attackerDelta = 0;
  let defenderDelta = 0;
  let reason = "No alignment change";

  // Self-defense pays FIRST — it is the defender's rule and must survive the
  // NPC-attacker short-circuit below. A player who beats off a pirate raider
  // earns the same standing whether the raider was an NPC or another player
  // (this clause used to sit after the early return, so NPC ambushes — the
  // common case — silently paid nothing).
  if (defender.isPlayer && winner === "defender" && attacker.alignment === "pirate") {
    defenderDelta = COMBAT_CONFIG.SELF_DEFENSE_ALIGNMENT;
  }

  if (!attacker.isPlayer) {
    return {
      attackerDelta,
      defenderDelta,
      reason: defenderDelta > 0 ? "Defender gained reputation for self-defense" : "NPC attacker - no alignment changes",
    };
  }

  const won = winner === "attacker";
  if (defender.isPlayer) {
    if (defender.alignment === "federation") {
      attackerDelta = won ? -8 : -3;
      reason = `Attacked Federation player (${won ? "won" : "lost"})`;
    } else if (defender.alignment === "pirate") {
      attackerDelta = won ? 6 : 2;
      reason = `Fought Pirate player (${won ? "won" : "lost"})`;
    } else {
      attackerDelta = won ? -2 : -1;
      reason = `Attacked neutral player (${won ? "won" : "lost"})`;
    }
  } else {
    if (defender.alignment === "federation") {
      attackerDelta = won ? -6 : -2;
      reason = `Attacked Federation forces (${won ? "won" : "lost"})`;
    } else if (defender.alignment === "pirate") {
      attackerDelta = won ? 4 : 1;
      reason = `Fought Pirate raiders (${won ? "won" : "lost"})`;
    } else {
      attackerDelta = won ? -1 : 0;
      reason = won ? "Attacked neutral trader" : "Failed attack on neutral";
    }
  }

  if (defenderDelta > 0) reason += " | Defender gained reputation for self-defense";

  return { attackerDelta, defenderDelta, reason };
}

function calculateReputationChanges(
  winProbability: number,
  defenderTier: number,
  attackerTier: number
): CombatEffects["reputation"] {
  const closeFight = Math.abs(winProbability - 0.5);
  const baseRep = Math.floor(300 * (1 - 2 * closeFight));
  const defenderTierMultiplier = 0.5 + defenderTier * 0.25;
  const attackerTierMultiplier = 0.5 + attackerTier * 0.25;
  return {
    attackerGain: Math.max(50, Math.min(450, Math.floor(baseRep * defenderTierMultiplier))),
    defenderGain: Math.max(25, Math.min(300, Math.floor(baseRep * attackerTierMultiplier * 0.5))),
  };
}
