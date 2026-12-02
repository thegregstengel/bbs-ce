/**
 * Planet siege domain math (walkthrough item 22) — v1 siegeCombat +
 * planetAttackV1 parameterized, hull-model-native defeat. Golden values are
 * pinned against the legacy formulas (functions/src/combat/siegeCombat.ts +
 * planet/planetAttackV1.ts + config/siegeConfig.ts).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  planetDefenseBonus,
  planetRaidLoot,
  planetStructuralDefense,
  planetWalletSteal,
  resolvePlanetSiege,
  validatePlanetConfig,
  type PlanetConfig,
} from "../planets.js";

const config = DEFAULT_PLANET_CONFIG;

/** rng that replays a fixed sequence (call order: jitter draw, then win roll). */
function seq(values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)]!;
}

describe("planetDefenseBonus — MULTIPLICATIVE structure bonus", () => {
  it("compounds shield and citadel multiplicatively (v1 #819), not additively", () => {
    // 5/5: (1 + 0.15×5) × (1 + 0.10×5) − 1 = 1.75 × 1.5 − 1 = +162.5%.
    // The additive reading would be 0.75 + 0.5 = +125% — explicitly wrong.
    const bonus = planetDefenseBonus(config, { shield: 5, citadel: 5 });
    expect(bonus).toBeCloseTo(1.625, 10);
    expect(bonus).not.toBeCloseTo(1.25, 2);
  });

  it("degenerates cleanly at partial and zero structures", () => {
    expect(planetDefenseBonus(config, {})).toBe(0);
    expect(planetDefenseBonus(config, { shield: 2 })).toBeCloseTo(0.3, 10);
    expect(planetDefenseBonus(config, { citadel: 3 })).toBeCloseTo(0.3, 10);
    // shield 1 + citadel 1: 1.15 × 1.1 − 1 = 0.265 (cross-term present).
    expect(planetDefenseBonus(config, { shield: 1, citadel: 1 })).toBeCloseTo(0.265, 10);
  });
});

describe("planetStructuralDefense — garrison-independent flat defense (v1 #977)", () => {
  it("is 12/level shield + 25/level citadel; 185 at 5/5", () => {
    expect(planetStructuralDefense(config, { shield: 5, citadel: 5 })).toBe(185);
    expect(planetStructuralDefense(config, { shield: 1 })).toBe(12);
    expect(planetStructuralDefense(config, { citadel: 1 })).toBe(25);
    expect(planetStructuralDefense(config, {})).toBe(0);
  });
});

describe("resolvePlanetSiege", () => {
  const attacker = { fighters: 100, shields: 150, torps: 10, hull: 100, hasCombatAi: false };

  it("computes v1 power weights and the defender floor; probability clamps to [0, 1]", () => {
    // Zero-garrison, zero-structure planet: defender floors at 10.
    // A = 100×0.8 + 150×1.2 + 10×2 = 280; p = 280/290 + jitter.
    const r = resolvePlanetSiege(config, attacker, { garrison: 0, structures: {} }, seq([0.5, 0]));
    expect(r.winProbability).toBeCloseTo(280 / 290, 10); // jitter 0 at rng 0.5
    // Overwhelming attacker + max positive jitter still clamps at 1.
    const clamped = resolvePlanetSiege(config, { ...attacker, fighters: 1_000_000 }, { garrison: 0, structures: {} }, seq([1, 0]));
    expect(clamped.winProbability).toBe(1);
    // Hopeless attacker + max negative jitter clamps at 0 (and cannot win).
    const hopeless = resolvePlanetSiege(
      config,
      { fighters: 0, shields: 0, torps: 0, hull: 100, hasCombatAi: false },
      { garrison: 1_000_000, structures: {} },
      seq([0, 0])
    );
    expect(hopeless.winProbability).toBe(0);
    expect(hopeless.won).toBe(false);
  });

  it("folds the multiplicative defense bonus AND flat structural defense into defender power", () => {
    // garrison 100, 5/5 structures: D = 100×0.8×2.625 + 185 = 395.
    const r = resolvePlanetSiege(config, attacker, { garrison: 100, structures: { shield: 5, citadel: 5 } }, seq([0.5, 0]));
    expect(r.winProbability).toBeCloseTo(280 / (280 + 395), 10);
  });

  it("boosts effective fighters ×1.2 with combat_ai (ceil, v1 parity)", () => {
    const boosted = resolvePlanetSiege(config, { ...attacker, hasCombatAi: true }, { garrison: 100, structures: {} }, seq([0.5, 0]));
    // A = ceil(100×1.2)×0.8 + 150×1.2 + 20 = 96 + 200 = 296; D = 80.
    expect(boosted.winProbability).toBeCloseTo(296 / 376, 10);
  });

  it("WIN: garrison halves (floor); attrition scales by (1−p) and never spills", () => {
    const r = resolvePlanetSiege(config, attacker, { garrison: 25, structures: {} }, seq([0.5, 0]));
    expect(r.won).toBe(true);
    expect(r.garrisonAfter).toBe(12); // floor(25 × 0.5)
    const p = r.winProbability;
    expect(r.attackerLosses.fighters).toBe(Math.floor(100 * (1 - p) * 0.3));
    expect(r.attackerLosses.damage).toBe(Math.floor(150 * (1 - p) * 0.2));
    expect(r.attackerLosses.damage).toBeLessThanOrEqual(attacker.shields); // cannot spill on a win
  });

  it("DEFEAT: ALL fighters, damage strips shields with hull overflow; garrison −20%", () => {
    const r = resolvePlanetSiege(config, attacker, { garrison: 100_000, structures: {} }, seq([0.5, 0.999999]));
    expect(r.won).toBe(false);
    expect(r.garrisonAfter).toBe(80_000); // floor(g × 0.8)
    expect(r.attackerLosses.fighters).toBe(100); // everything
    // max(shields, floor((150+100) × 0.75)) = max(150, 187) = 187 ≥ shields.
    expect(r.attackerLosses.damage).toBe(187);
    expect(r.attackerLosses.damage).toBeGreaterThanOrEqual(attacker.shields);
  });

  it("DEFEAT damage never drops below current shields (shields ALWAYS strip)", () => {
    // Worn hull: (150 + 10) × 0.75 = 120 < 150 shields — the max() keeps the wipe.
    const r = resolvePlanetSiege(
      config,
      { ...attacker, hull: 10 },
      { garrison: 100_000, structures: {} },
      seq([0.5, 0.999999])
    );
    expect(r.attackerLosses.damage).toBe(150);
  });
});

describe("planetRaidLoot — 25% of each commodity, greedy holds cap (v1 order)", () => {
  const volumes = { fuel: 1, organics: 1, equipment: 2 };

  it("takes 25% (floored) of each when holds allow", () => {
    expect(planetRaidLoot(config, { fuel: 100, organics: 42, equipment: 30 }, 1_000, volumes)).toEqual({
      fuel: 25,
      organics: 10,
      equipment: 7,
    });
  });

  it("caps greedily fuel → organics → equipment, equipment at 2 vol/unit", () => {
    // want 25/25/25; free 40: fuel 25 (15 left) → organics 15 (0 left) → equipment 0.
    expect(planetRaidLoot(config, { fuel: 100, organics: 100, equipment: 100 }, 40, volumes)).toEqual({
      fuel: 25,
      organics: 15,
    });
    // free 56: fuel 25, organics 25, then floor(6/2)=3 equipment.
    expect(planetRaidLoot(config, { fuel: 100, organics: 100, equipment: 100 }, 56, volumes)).toEqual({
      fuel: 25,
      organics: 25,
      equipment: 3,
    });
  });

  it("returns nothing on full holds or empty storage", () => {
    expect(planetRaidLoot(config, { fuel: 100 }, 0, volumes)).toEqual({});
    expect(planetRaidLoot(config, {}, 100, volumes)).toEqual({});
    expect(planetRaidLoot(config, { fuel: 3 }, 100, volumes)).toEqual({}); // floor(3×0.25) = 0
  });
});

describe("planetWalletSteal — 10% of the WALLET, capped 5,000", () => {
  it("floors, caps, and never goes negative", () => {
    expect(planetWalletSteal(config, 12_345)).toBe(1_234);
    expect(planetWalletSteal(config, 500_000)).toBe(5_000);
    expect(planetWalletSteal(config, 0)).toBe(0);
    expect(planetWalletSteal(config, -50)).toBe(0);
  });
});

describe("validatePlanetConfig — siege block", () => {
  it("accepts the defaults", () => {
    expect(validatePlanetConfig(config)).toEqual([]);
  });

  it("rejects out-of-range siege values", () => {
    const bad: PlanetConfig = {
      ...config,
      siege: {
        ...config.siege,
        defeatLossRate: 0,
        lootStoragePct: 1.5,
        garrisonSurvivalOnWin: 1,
        captureTruceHours: 0,
        winProbJitter: 0.9,
      },
    };
    const errors = validatePlanetConfig(bad);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("defeatLossRate"),
        expect.stringContaining("lootStoragePct"),
        expect.stringContaining("garrisonSurvivalOnWin"),
        expect.stringContaining("captureTruceHours"),
        expect.stringContaining("winProbJitter"),
      ])
    );
  });

  it("rejects a missing siege block (stored configs default-fill in the loader)", () => {
    const { siege: _siege, ...rest } = config;
    expect(validatePlanetConfig(rest as PlanetConfig)).toEqual([expect.stringContaining("missing siege block")]);
  });
});
