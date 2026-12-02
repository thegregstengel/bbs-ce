/**
 * Tech hub v1-restore modules — every wiring point, as DYNAMIC read-time
 * bonuses (never v1's snapshot-at-purchase): cargo_compressors (holds),
 * shield_booster (max shields), combat_ai (fighter effectiveness),
 * warp_optimizer (warp turn cost), advanced_sensors (stealth detection).
 */
import { describe, expect, it } from "vitest";
import {
  COMBAT_CONFIG,
  COMBAT_STAT_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_TECHHUB_CATALOG,
  TECHHUB_EFFECTS,
  TESSERACT_TURN_COST,
  calculateAttackPower,
  calculateDefensePower,
  effectiveHoldsOf,
  maxStatsFor,
  normalizeTech,
  resolveCombat,
  techHoldBonus,
  techModule,
  techShieldBonus,
  upgradeLadder,
  validateTechhubCatalog,
  warpTurnCost,
  type CombatParticipant,
  type HazardFlags,
} from "../index.js";

const scout = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "starter_scout")!; // holds 20, shields 15

describe("catalog: the five restored v1 modules", () => {
  it("carries every restored row with v1 pricing and level gates, and validates", () => {
    expect(validateTechhubCatalog(DEFAULT_TECHHUB_CATALOG)).toEqual([]);
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "cargo_compressors")).toMatchObject({ cost: 8_000, minLevel: 5 });
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "shield_booster")).toMatchObject({ cost: 10_000, minLevel: 6 });
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "combat_ai")).toMatchObject({ cost: 15_000, minLevel: 10 });
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "warp_optimizer")).toMatchObject({ cost: 18_000, minLevel: 12 });
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "advanced_sensors")).toMatchObject({ cost: 15_000, minLevel: 12 });
  });

  it("keeps the faction exclusives untouched", () => {
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "patrol_transponder")).toMatchObject({ factionLock: "federation" });
    expect(techModule(DEFAULT_TECHHUB_CATALOG, "false_manifest")).toMatchObject({ factionLock: "pirate" });
  });
});

describe("cargo_compressors / shield_booster: effective max stats", () => {
  it("bonuses are floor(pct × BASE stat) and zero without the flag", () => {
    expect(techHoldBonus(20, { cargo_compressors: true })).toBe(4); // floor(20 × 0.20)
    expect(techHoldBonus(23, { cargo_compressors: true })).toBe(4); // floor(4.6) — rounding
    expect(techHoldBonus(20, {})).toBe(0);
    expect(techHoldBonus(20, undefined)).toBe(0);
    expect(techShieldBonus(15, { shield_booster: true })).toBe(2); // floor(2.25) — rounding
    expect(techShieldBonus(100, { shield_booster: true })).toBe(15);
    expect(techShieldBonus(100, {})).toBe(0);
  });

  it("maxStatsFor = tier gains + module bonus off BASE stats (not tiered stats)", () => {
    const bare = maxStatsFor(scout, normalizeTech({}));
    expect(bare).toMatchObject({ holds: 20, shields: 15 });

    const modded = maxStatsFor(scout, normalizeTech({ modules: { cargo_compressors: true, shield_booster: true } }));
    expect(modded.holds).toBe(20 + 4);
    expect(modded.shields).toBe(15 + 2);

    // Fully hold-tiered hull: bonus still computed from BASE holds.
    const tierGain = upgradeLadder(scout, "holds").reduce((s, t) => s + t.gain, 0);
    const tiered = maxStatsFor(scout, normalizeTech({ holdTier: 5, modules: { cargo_compressors: true } }));
    expect(tiered.holds).toBe(20 + tierGain + 4);
  });

  it("effectiveHoldsOf reads the stored (tiered) holds column + the dynamic bonus", () => {
    const ship = { holds: 26, upgrades: { modules: { cargo_compressors: true } } };
    expect(effectiveHoldsOf(scout, ship)).toBe(26 + 4);
    expect(effectiveHoldsOf(scout, { holds: 26, upgrades: {} })).toBe(26);
    expect(effectiveHoldsOf(undefined, ship)).toBe(26); // unknown hull: no silent bonus
  });
});

describe("warp_optimizer: warp turn cost", () => {
  it("shaves 1 turn off the ceil(distance/level) cost", () => {
    expect(warpTurnCost(10, 2)).toBe(5);
    expect(warpTurnCost(10, 2, true)).toBe(4);
    expect(warpTurnCost(7, 3, true)).toBe(2); // ceil(7/3)=3 → 2
  });

  it("never drops below 1 turn", () => {
    expect(warpTurnCost(1, 5, true)).toBe(1);
    expect(warpTurnCost(3, 3, true)).toBe(1);
  });

  it("tesseract's flat cost is a separate constant the optimizer never touches", () => {
    expect(TESSERACT_TURN_COST).toBe(25);
  });
});

// ── combat_ai in the resolver ─────────────────────────────────────────────
const CLEAR: HazardFlags = { nebula: false, asteroid: false, radiation: false, ionStorm: false };
const ION: HazardFlags = { nebula: false, asteroid: false, radiation: false, ionStorm: true };

/** Fighters-only participant so the fighter term is the whole power figure. */
function fighterShip(overrides: Partial<CombatParticipant> = {}): CombatParticipant {
  return {
    id: "p",
    alignment: "neutral",
    xpTier: 1,
    region: "fed_core", // no attacker/neutral-defender region bonus
    fighters: 1000,
    shields: 0,
    torpedoes: 0,
    hull: 100,
    role: { offense: 1, defense: 1, escapeRating: 0.4, basePower: 0, lootFactor: { credits: 0.25, cargo: 0.3 }, creditCap: 20000 },
    isPlayer: true,
    ...overrides,
  };
}

describe("combat_ai: +20% fighter effectiveness in the resolver", () => {
  it("multiplies the fighter attack contribution by exactly 1.2", () => {
    const bare = calculateAttackPower(fighterShip(), "fed_core", CLEAR);
    const ai = calculateAttackPower(fighterShip({ techUpgrades: { combat_ai: true } }), "fed_core", CLEAR);
    expect(bare).toBeCloseTo(COMBAT_STAT_CONFIG.fighters.attackWeight * 1000, 6);
    expect(ai / bare).toBeCloseTo(1 + COMBAT_CONFIG.COMBAT_AI_FIGHTER_BONUS, 6);
  });

  it("multiplies the fighter defense contribution by exactly 1.2", () => {
    const bare = calculateDefensePower(fighterShip(), "fed_core", CLEAR);
    const ai = calculateDefensePower(fighterShip({ techUpgrades: { combat_ai: true } }), "fed_core", CLEAR);
    expect(bare).toBeCloseTo(COMBAT_STAT_CONFIG.fighters.defenseWeight * 1000, 6);
    expect(ai / bare).toBeCloseTo(1 + COMBAT_CONFIG.COMBAT_AI_FIGHTER_BONUS, 6);
  });

  it("degrades in ion storms like every other tech module", () => {
    const bare = calculateAttackPower(fighterShip(), "fed_core", ION);
    const ai = calculateAttackPower(fighterShip({ techUpgrades: { combat_ai: true } }), "fed_core", ION);
    const degraded = COMBAT_CONFIG.COMBAT_AI_FIGHTER_BONUS * (1 - COMBAT_CONFIG.HAZARD_ION_STORM_TECH_PENALTY);
    expect(ai / bare).toBeCloseTo(1 + degraded, 6);
  });
});

describe("advanced_sensors: stealth first-strike counter", () => {
  const stealthAttacker = () =>
    fighterShip({ id: "a", region: "middle", techUpgrades: { stealth_plating: true }, roleCombatBonus: 0 });
  const defenderWith = (techUpgrades: Record<string, boolean>) =>
    fighterShip({ id: "d", region: "middle", techUpgrades });

  function winProb(defTech: Record<string, boolean>): number {
    const r = resolveCombat(stealthAttacker(), defenderWith(defTech), { allowRetreat: false, rng: () => 0.5 });
    return r.calculations.winProbability;
  }

  it("advanced_sensors blunts the stealth first-strike bonus by the configured amount", () => {
    const blind = winProb({});
    const sensing = winProb({ advanced_sensors: true });
    expect(blind - sensing).toBeCloseTo(COMBAT_CONFIG.SENSORS_NEGATE_STEALTH, 6);
  });

  it("the legacy 'sensors' alias is dead — nothing ever wrote it", () => {
    expect(winProb({ sensors: true })).toBeCloseTo(winProb({}), 10);
  });
});
