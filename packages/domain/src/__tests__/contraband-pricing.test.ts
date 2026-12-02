/**
 * Contraband market pricing and patrol penalty basis: the fence shelf is a
 * fraction of the local honest price, the zero-risk fence round trip stays at
 * or under 2x, and patrol fines/bribes price what the seized cargo cost.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTRABAND_CATALOG,
  DEFAULT_CONTRABAND_BUY_FACTOR,
  DEFAULT_SMUGGLING_CONFIG,
  contrabandBuyFactor,
  contrabandBuyPrice,
  fenceSalePrice,
  patrolSeizurePlan,
  validateSmugglingEconomy,
} from "../smuggling.js";
import { DEFAULT_MARKET_CATALOG } from "../market-catalog-defaults.js";

describe("contraband buy price", () => {
  it("is the local honest price × the row factor, floored, never below 1", () => {
    const row = DEFAULT_CONTRABAND_CATALOG.rows.find((r) => r.key === "stolen_equipment")!;
    expect(contrabandBuyPrice(270, row)).toBe(Math.floor(270 * 0.8));
    expect(contrabandBuyPrice(0, row)).toBe(1);
  });

  it("a stored row that predates the knob inherits the default catalog's factor", () => {
    expect(contrabandBuyFactor({ key: "black_tech" })).toBe(1.0);
    expect(contrabandBuyFactor({ key: "stolen_equipment" })).toBe(0.8);
    expect(contrabandBuyFactor({ key: "some_new_row" })).toBe(DEFAULT_CONTRABAND_BUY_FACTOR);
    expect(contrabandBuyFactor({ key: "black_tech", buyFactor: 0.9 })).toBe(0.9);
  });

  it("buying at a fence and selling straight back LOSES (#343)", () => {
    for (const row of DEFAULT_CONTRABAND_CATALOG.rows) {
      const honest = 300;
      const ratio = fenceSalePrice(honest, DEFAULT_SMUGGLING_CONFIG) / contrabandBuyPrice(honest, row);
      expect(ratio).toBeLessThan(1);
      if (row.key !== "black_tech") expect(ratio).toBeCloseTo(0.875, 2);
    }
  });

  it("per-purchase batches: black tech 30, the staples 50 (#339)", () => {
    const caps = Object.fromEntries(DEFAULT_CONTRABAND_CATALOG.rows.map((r) => [r.key, r.maxUnitsPerTxn]));
    expect(caps).toEqual({ stolen_equipment: 50, illicit_organics: 50, black_tech: 30 });
  });
});

describe("validator", () => {
  it("the default catalog passes the §7.1 invariant", () => {
    expect(validateSmugglingEconomy(DEFAULT_CONTRABAND_CATALOG, DEFAULT_SMUGGLING_CONFIG, DEFAULT_MARKET_CATALOG)).toEqual([]);
  });

  it("rejects a factor that re-opens a profitable fence round trip (#436), and a bad cap", () => {
    // 0.7 fence / 0.6 shelf = 1.17x: profitable → rejected.
    const cheap = { rows: [{ ...DEFAULT_CONTRABAND_CATALOG.rows[0]!, buyFactor: 0.6 }] };
    expect(validateSmugglingEconomy(cheap, DEFAULT_SMUGGLING_CONFIG, DEFAULT_MARKET_CATALOG).join("\n")).toContain("round trip");
    const badCap = { rows: [{ ...DEFAULT_CONTRABAND_CATALOG.rows[0]!, maxUnitsPerTxn: 0 }] };
    expect(validateSmugglingEconomy(badCap, DEFAULT_SMUGGLING_CONFIG, DEFAULT_MARKET_CATALOG).join("\n")).toContain("maxUnitsPerTxn");
  });
});

describe("patrol penalty basis", () => {
  const volumes = { stolen_equipment: 2, illicit_organics: 1 };
  it("prices the seized units at their recorded cost", () => {
    const plan = patrolSeizurePlan(
      [{ commodity: "illicit_organics", units: 5, avgCost: 40 }],
      volumes,
      DEFAULT_CONTRABAND_CATALOG,
      3
    );
    expect(plan.seizedUnits).toBe(2);
    expect(plan.streetValue).toBe(80);
  });

  it("falls back to the supplied current price for lots with no recorded cost", () => {
    const plan = patrolSeizurePlan(
      [{ commodity: "illicit_organics", units: 5, avgCost: 0 }],
      volumes,
      DEFAULT_CONTRABAND_CATALOG,
      3,
      () => 25
    );
    expect(plan.streetValue).toBe(50);
  });
});
