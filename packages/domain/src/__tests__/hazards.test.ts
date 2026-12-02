/** Hazard entry damage — v1 hazardEffects parity, deterministic under injected RNG. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HAZARD_DAMAGE_CONFIG,
  rollHazardDamage,
  validateHazardDamageConfig,
  seededRng,
  type HazardDamageConfig,
} from "../index.js";

/** Fixed-sequence RNG: yields the given draws in order (fails loud past the end). */
function scriptedRng(draws: number[]): () => number {
  let i = 0;
  return () => {
    if (i >= draws.length) throw new Error(`rng exhausted after ${draws.length} draws`);
    return draws[i++]!;
  };
}

describe("DEFAULT_HAZARD_DAMAGE_CONFIG", () => {
  it("is valid and matches v1 numbers (asteroid 20% of 10–20, radiation flat 25, minefield 40% of 40–60)", () => {
    expect(validateHazardDamageConfig(DEFAULT_HAZARD_DAMAGE_CONFIG)).toEqual([]);
    expect(DEFAULT_HAZARD_DAMAGE_CONFIG.types.asteroid_field).toEqual({
      triggerChancePct: 20,
      damageMin: 10,
      damageMax: 20,
      effect: "shield_damage",
    });
    expect(DEFAULT_HAZARD_DAMAGE_CONFIG.types.radiation_zone).toEqual({
      triggerChancePct: 100,
      damageMin: 25,
      damageMax: 25,
      effect: "shield_damage",
    });
    expect(DEFAULT_HAZARD_DAMAGE_CONFIG.types.minefield).toEqual({
      triggerChancePct: 40,
      damageMin: 40,
      damageMax: 60,
      effect: "explosion",
    });
    // Zero-damage informationals.
    expect(DEFAULT_HAZARD_DAMAGE_CONFIG.types.ion_storm!.damageMax).toBe(0);
    expect(DEFAULT_HAZARD_DAMAGE_CONFIG.types.nebula!.damageMax).toBe(0);
    // Warp pass-through rolls at a quarter of the arrival chance.
    expect(DEFAULT_HAZARD_DAMAGE_CONFIG.warpTransitChanceMultiplier).toBe(0.25);
  });

  it("covers every hazard type the generator emits", () => {
    // galaxy-gen hazardsPass HAZARD_TABLE — a new generator type must get a tuning row.
    for (const t of ["asteroid_field", "radiation_zone", "ion_storm", "nebula"]) {
      expect(DEFAULT_HAZARD_DAMAGE_CONFIG.types[t]).toBeDefined();
    }
  });
});

describe("validateHazardDamageConfig", () => {
  it("rejects bad percentages, inverted ranges, and missing effects", () => {
    const bad: HazardDamageConfig = {
      types: {
        a: { triggerChancePct: 120, damageMin: 5, damageMax: 3, effect: "" },
      },
      warpTransitChanceMultiplier: 2,
    };
    const errors = validateHazardDamageConfig(bad);
    expect(errors).toHaveLength(4);
    expect(validateHazardDamageConfig({ types: {}, warpTransitChanceMultiplier: 0.25 } as HazardDamageConfig)).toHaveLength(1);
  });
});

describe("rollHazardDamage", () => {
  it("asteroid field: 20% trigger then 10–20 damage roll", () => {
    // Trigger roll 0.19 (< 0.20) hits; damage roll 0 → min (10).
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], scriptedRng([0.19, 0]))).toEqual([
      { hazardType: "asteroid_field", effect: "shield_damage", damage: 10 },
    ]);
    // Damage roll just under 1 → max (20).
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], scriptedRng([0.19, 0.999]))).toEqual([
      { hazardType: "asteroid_field", effect: "shield_damage", damage: 20 },
    ]);
    // Trigger roll 0.20 misses → avoided, no damage draw consumed.
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], scriptedRng([0.2]))).toEqual([
      { hazardType: "asteroid_field", effect: "avoided", damage: 0 },
    ]);
  });

  it("radiation zone always deals exactly 25", () => {
    const rolls = rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["radiation_zone"], scriptedRng([0.999, 0.5]));
    expect(rolls).toEqual([{ hazardType: "radiation_zone", effect: "shield_damage", damage: 25 }]);
  });

  it("ion storm and nebula trigger with zero damage and no damage draw", () => {
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["ion_storm", "nebula"], scriptedRng([0.5, 0.5]))).toEqual([
      { hazardType: "ion_storm", effect: "system_disruption", damage: 0 },
      { hazardType: "nebula", effect: "sensor_interference", damage: 0 },
    ]);
  });

  it("scales the trigger chance (not the damage) under a transit chance multiplier", () => {
    // Radiation is a certainty on arrival; at ×0.25 the effective chance is 25%.
    const mult = DEFAULT_HAZARD_DAMAGE_CONFIG.warpTransitChanceMultiplier;
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["radiation_zone"], scriptedRng([0.249, 0.5]), mult)).toEqual([
      { hazardType: "radiation_zone", effect: "shield_damage", damage: 25 }, // damage roll unchanged
    ]);
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["radiation_zone"], scriptedRng([0.25]), mult)).toEqual([
      { hazardType: "radiation_zone", effect: "avoided", damage: 0 },
    ]);
    // Asteroid 20% → 5% in transit; a hit still rolls the full 10–20 range.
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], scriptedRng([0.049, 0.999]), mult)).toEqual([
      { hazardType: "asteroid_field", effect: "shield_damage", damage: 20 },
    ]);
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], scriptedRng([0.05]), mult)).toEqual([
      { hazardType: "asteroid_field", effect: "avoided", damage: 0 },
    ]);
  });

  it("skips hazard types absent from the config", () => {
    expect(rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["mystery_rift"], scriptedRng([]))).toEqual([]);
  });

  it("stacks multiple hazards in one sector, in order", () => {
    const rolls = rollHazardDamage(
      DEFAULT_HAZARD_DAMAGE_CONFIG,
      ["radiation_zone", "asteroid_field"],
      scriptedRng([0.0, 0.9, 0.1, 0.5]) // radiation trigger + damage; asteroid trigger 0.1 hits, damage 0.5 → 15
    );
    expect(rolls).toEqual([
      { hazardType: "radiation_zone", effect: "shield_damage", damage: 25 },
      { hazardType: "asteroid_field", effect: "shield_damage", damage: 15 },
    ]);
  });

  it("is deterministic and in-range under a seeded RNG", () => {
    const damages = new Set<number>();
    for (let seed = 1; seed <= 200; seed++) {
      const rolls = rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], seededRng(seed));
      const again = rollHazardDamage(DEFAULT_HAZARD_DAMAGE_CONFIG, ["asteroid_field"], seededRng(seed));
      expect(again).toEqual(rolls);
      const roll = rolls[0]!;
      if (roll.effect === "shield_damage") {
        expect(roll.damage).toBeGreaterThanOrEqual(10);
        expect(roll.damage).toBeLessThanOrEqual(20);
        damages.add(roll.damage);
      } else {
        expect(roll).toEqual({ hazardType: "asteroid_field", effect: "avoided", damage: 0 });
      }
    }
    expect(damages.size).toBeGreaterThan(1); // the roll actually varies
  });
});
