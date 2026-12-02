/** W2 planet income knobs — #354/#355/#356/#357. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  exportDividend,
  planetProduction,
  tillAutoBankAmount,
  tradingPostSalesConfig,
  validatePlanetConfig,
} from "../planets.js";

describe("planet income defaults", () => {
  it("dividend 45/unit (#354) and citadel +15%/level production (#357)", () => {
    expect(DEFAULT_PLANET_CONFIG.exportCreditsPerUnit).toBe(45);
    expect(DEFAULT_PLANET_CONFIG.citadelProductionBonusPerLevel).toBe(0.15);
    const base = { structures: {}, population: 500, populationCap: 500, region: "middle" as const };
    const c5 = planetProduction(DEFAULT_PLANET_CONFIG, { ...base, structures: { citadel: 5 } });
    const c0 = planetProduction(DEFAULT_PLANET_CONFIG, base);
    expect(c5.fuel).toBe(Math.floor(c0.fuel * 1.75));
  });

  it("dividend pays on min(fresh, deposited) per commodity", () => {
    const fresh = { fuel: 30, organics: 20, equipment: 10 };
    expect(exportDividend(DEFAULT_PLANET_CONFIG, fresh, fresh)).toBe(60 * 45);
    expect(exportDividend(DEFAULT_PLANET_CONFIG, fresh, { fuel: 0, organics: 0, equipment: 0 })).toBe(0);
    expect(exportDividend(DEFAULT_PLANET_CONFIG, fresh, { fuel: 99, organics: 10, equipment: 0 })).toBe(40 * 45);
  });
});

describe("trading-post sales block (#355/#356)", () => {
  it("absent block (stored prod rows) → defaults; validates clean", () => {
    const { tradingPostSales: _omit, ...stored } = DEFAULT_PLANET_CONFIG;
    expect(tradingPostSalesConfig({})).toEqual({ localPortSales: true, tillAutoBankPct: 0.5 });
    expect(validatePlanetConfig(stored)).toEqual([]);
  });

  it("rejects an out-of-range bank share", () => {
    for (const bad of [-0.1, 1.5, Number.NaN]) {
      const errors = validatePlanetConfig({ ...DEFAULT_PLANET_CONFIG, tradingPostSales: { tillAutoBankPct: bad } });
      expect(errors.some((e) => e.includes("tillAutoBankPct"))).toBe(true);
    }
  });

  it("banks floor(till × pct), never more than the till", () => {
    expect(tillAutoBankAmount(10_001, { tillAutoBankPct: 0.5 })).toBe(5_000);
    expect(tillAutoBankAmount(10_000, { tillAutoBankPct: 1 })).toBe(10_000);
    expect(tillAutoBankAmount(0, { tillAutoBankPct: 0.5 })).toBe(0);
    expect(tillAutoBankAmount(500, { tillAutoBankPct: 0 })).toBe(0);
  });
});
