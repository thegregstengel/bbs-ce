/** Planet armory (#376) — torp production, the garrison reserve, and the load planner. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_ARMORY_CONFIG,
  DEFAULT_PLANET_CONFIG,
  TURN_COSTS,
  armoryGarrisonReserve,
  armoryTorpCapFor,
  armoryTorpProduction,
  planArmoryLoad,
  planetArmoryConfig,
  validatePlanetConfig,
  type PlanetConfig,
} from "../index.js";

const A = DEFAULT_PLANET_ARMORY_CONFIG;
const state = (over: Partial<Parameters<typeof planArmoryLoad>[0]> = {}) => ({
  garrison: 500,
  garrisonCap: 500,
  armoryTorps: 30,
  barracksLevel: 2,
  shipRoom: { fighters: 1000, torps: 1000 },
  ...over,
});

describe("armory config", () => {
  it("a stored planet_config with no armory block reads the shipped defaults (no paste needed)", () => {
    const { armory: _drop, ...stored } = DEFAULT_PLANET_CONFIG;
    expect(planetArmoryConfig(stored as PlanetConfig)).toEqual(A);
    expect(validatePlanetConfig(stored as PlanetConfig)).toEqual([]);
  });

  it("a partial block keeps the other defaults", () => {
    expect(planetArmoryConfig({ armory: { torpsPerBarracksLevel: 3 } })).toEqual({
      ...A,
      torpsPerBarracksLevel: 3,
    });
  });

  it("validates bad knobs", () => {
    const bad = {
      ...DEFAULT_PLANET_CONFIG,
      armory: { torpsPerBarracksLevel: -1, garrisonReserveFraction: 2, minBarracksLevel: 0 },
    };
    const errors = validatePlanetConfig(bad);
    expect(errors.some((e) => e.includes("armory.torpsPerBarracksLevel"))).toBe(true);
    expect(errors.some((e) => e.includes("armory.garrisonReserveFraction"))).toBe(true);
    expect(errors.some((e) => e.includes("armory.minBarracksLevel"))).toBe(true);
  });

  it("loading costs one turn (the turn table is the one authority)", () => {
    expect(TURN_COSTS.planetLoadArmory).toBe(1);
  });
});

describe("torp production", () => {
  it("builds torpsPerBarracksLevel per level per tick, capped at barracks × torpCapPerBarracksLevel", () => {
    const cfg = DEFAULT_PLANET_CONFIG;
    expect(armoryTorpProduction(cfg, { barracks: 3 }, 0)).toBe(3 * A.torpsPerBarracksLevel);
    expect(armoryTorpCapFor(cfg, { barracks: 3 })).toBe(3 * A.torpCapPerBarracksLevel);
    const cap = armoryTorpCapFor(cfg, { barracks: 3 });
    expect(armoryTorpProduction(cfg, { barracks: 3 }, cap - 1)).toBe(1);
    expect(armoryTorpProduction(cfg, { barracks: 3 }, cap)).toBe(0);
    // Above the cap (barracks lost to a config change) never goes negative.
    expect(armoryTorpProduction(cfg, { barracks: 1 }, cap)).toBe(0);
    expect(armoryTorpProduction(cfg, {}, 0)).toBe(0);
  });
});

describe("planArmoryLoad", () => {
  it("draws fighters only above the garrison reserve", () => {
    const reserve = armoryGarrisonReserve(DEFAULT_PLANET_CONFIG, 500);
    expect(reserve).toBe(Math.floor(500 * A.garrisonReserveFraction));
    const plan = planArmoryLoad(state(), { fighters: 10_000, torps: 0 }, A);
    expect(plan.errors).toEqual([]);
    expect(plan.fighters).toBe(500 - reserve);
    expect(plan.reserve).toBe(reserve);
  });

  it("clamps to the ship's bay room and the armory's torps", () => {
    const plan = planArmoryLoad(
      state({ shipRoom: { fighters: 7, torps: 100 } }),
      { fighters: 50, torps: 50 },
      A,
    );
    expect(plan).toMatchObject({ fighters: 7, torps: 30, errors: [] });
  });

  it("refuses a garrison at or under the reserve with nothing in the armory", () => {
    const plan = planArmoryLoad(
      state({ garrison: 100, armoryTorps: 0 }),
      { fighters: 5, torps: 5 },
      A,
    );
    expect(plan.errors).toEqual(["NOTHING_TO_LOAD"]);
    expect(plan.fighters + plan.torps).toBe(0);
  });

  it("says BAYS_FULL when the planet has stock but the ship has no room", () => {
    const plan = planArmoryLoad(
      state({ shipRoom: { fighters: 0, torps: 0 } }),
      { fighters: 5, torps: 5 },
      A,
    );
    expect(plan.errors).toEqual(["BAYS_FULL"]);
  });

  it("needs a barracks and a real quantity", () => {
    expect(
      planArmoryLoad(state({ barracksLevel: 0 }), { fighters: 1, torps: 0 }, A).errors,
    ).toContain("NO_BARRACKS");
    expect(planArmoryLoad(state(), { fighters: 0, torps: 0 }, A).errors).toEqual(["BAD_QUANTITY"]);
    expect(planArmoryLoad(state(), { fighters: -1, torps: 2 }, A).errors).toEqual(["BAD_QUANTITY"]);
    expect(planArmoryLoad(state(), { fighters: 1.5, torps: 0 }, A).errors).toEqual([
      "BAD_QUANTITY",
    ]);
  });
});
