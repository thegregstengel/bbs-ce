import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  planetProduction,
  populationCapFor,
  populationGrowth,
  populationProductionMultiplier,
  validatePlanetConfig,
  type PlanetConfig,
} from "../planets.js";

/**
 * #341 invariants: habitat levels must never lower production, and every
 * habitat level's population cap must actually fill.
 */
const C = DEFAULT_PLANET_CONFIG;
const MAX_TICKS = 5_000;

function steadyState(config: PlanetConfig, level: number) {
  const structures = { habitat: level };
  const cap = populationCapFor(config, structures);
  let pop = config.startPopulation;
  let ticksToCap: number | null = null;
  for (let t = 1; t <= MAX_TICKS; t++) {
    const next = populationGrowth(config, pop, cap, structures);
    if (ticksToCap === null && next >= cap) ticksToCap = t;
    if (next === pop) break;
    pop = next;
  }
  const output = planetProduction(config, { structures, population: pop, populationCap: cap, region: "middle" });
  return { cap, pop, ticksToCap, output, total: output.fuel + output.organics + output.equipment };
}

// The stored live config predates `habitatProductionBonusPerLevel`: it must
// behave exactly like the defaults (accessor fallback, no paste needed).
const LIVE_SHAPE: PlanetConfig = (() => {
  const { habitatProductionBonusPerLevel: _drop, ...rest } = C;
  return rest as PlanetConfig;
})();

describe("habitat (#341)", () => {
  for (const [label, config] of [
    ["defaults", C],
    ["stored config without habitatProductionBonusPerLevel", LIVE_SHAPE],
  ] as const) {
    describe(label, () => {
      for (let L = 0; L <= config.structureMaxLevel; L++) {
        it(`habitat ${L}: steady-state population reaches the cap`, () => {
          const s = steadyState(config, L);
          expect(s.pop).toBe(s.cap);
          expect(s.ticksToCap).not.toBeNull();
        });
      }
      for (let L = 0; L < config.structureMaxLevel; L++) {
        it(`habitat ${L + 1} steady-state output ≥ habitat ${L} (and strictly more in total)`, () => {
          const lo = steadyState(config, L);
          const hi = steadyState(config, L + 1);
          for (const k of ["fuel", "organics", "equipment"] as const) expect(hi.output[k]).toBeGreaterThanOrEqual(lo.output[k]);
          expect(hi.total).toBeGreaterThan(lo.total);
        });
      }
    });
  }

  it("issue acceptance: a full L5 habitat out-produces a full L3", () => {
    expect(steadyState(C, 5).total).toBeGreaterThan(steadyState(C, 3).total);
  });

  it("habitat 0 follows the v1 shape (growth and production) at the configured base growth", () => {
    for (let pop = 0; pop <= 500; pop += 7) {
      // v1 formula with today's populationBaseGrowth (#340 raised it 10 → 15).
      const v1Growth = Math.min(pop + Math.floor(C.populationBaseGrowth - Math.floor(pop * 0.01)), 500);
      expect(populationGrowth(C, pop, 500, {})).toBe(v1Growth);
      expect(populationProductionMultiplier(C, pop)).toBeCloseTo(0.2 + (pop / 500) * 0.8, 12);
    }
  });

  it("the population multiplier is non-decreasing in population, so building a habitat never drops output", () => {
    let prev = -Infinity;
    for (let pop = 0; pop <= 2_000; pop += 5) {
      const m = populationProductionMultiplier(C, pop);
      expect(m).toBeGreaterThanOrEqual(prev);
      prev = m;
    }
    // Same colonists, bigger cap (habitat just built): output is unchanged.
    for (let L = 0; L < C.structureMaxLevel; L++) {
      const pop = populationCapFor(C, { habitat: L });
      const before = planetProduction(C, { structures: { habitat: L }, population: pop, populationCap: pop, region: "middle" });
      const after = planetProduction(C, {
        structures: { habitat: L + 1 },
        population: pop,
        populationCap: populationCapFor(C, { habitat: L + 1 }),
        region: "middle",
      });
      expect(after).toEqual(before);
    }
  });

  it("validator rejects a negative habitatProductionBonusPerLevel and accepts its absence", () => {
    expect(validatePlanetConfig({ ...C, habitatProductionBonusPerLevel: -0.1 })).toContain(
      "planet_config: habitatProductionBonusPerLevel must be >= 0"
    );
    expect(validatePlanetConfig(LIVE_SHAPE)).toEqual([]);
  });
});
