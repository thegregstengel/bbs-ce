/** Gap #41 — the trading-post auto-restock config block (accessor + validator). */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  DEFAULT_TRADING_POST_RESTOCK_CONFIG,
  tradingPostRestockConfig,
  validatePlanetConfig,
} from "../planets.js";

describe("tradingPostRestockConfig", () => {
  it("defaults in for a stored planet_config with no tradingPost block", () => {
    // Every LIVE galaxy's stored row predates the feature — no console paste.
    expect(tradingPostRestockConfig({})).toEqual(DEFAULT_TRADING_POST_RESTOCK_CONFIG);
    expect(tradingPostRestockConfig({ tradingPost: {} })).toEqual(DEFAULT_TRADING_POST_RESTOCK_CONFIG);
  });

  it("layers a PARTIAL console paste over the shipped defaults", () => {
    const merged = tradingPostRestockConfig({ tradingPost: { unitsPerLevelPerTick: 5 } });
    expect(merged.unitsPerLevelPerTick).toBe(5);
    expect(merged.enabled).toBe(true);
    expect(merged.stockCapPerLevel).toBe(DEFAULT_TRADING_POST_RESTOCK_CONFIG.stockCapPerLevel);
  });

  it("defaults the restock rate to the SALE rate — restock never outruns sales", () => {
    // The balance argument in the doc block: shelves must not fill faster than
    // the post can clear them, or stockCapPerLevel is doing all the work.
    expect(DEFAULT_TRADING_POST_RESTOCK_CONFIG.unitsPerLevelPerTick).toBe(20);
  });

  it("validates through the accessor, so an absent block never blocks a galaxy", () => {
    const { tradingPost: _drop, ...withoutBlock } = DEFAULT_PLANET_CONFIG;
    expect(validatePlanetConfig(withoutBlock)).toEqual([]);
    expect(validatePlanetConfig(DEFAULT_PLANET_CONFIG)).toEqual([]);
  });

  it("rejects nonsense knobs", () => {
    const bad = validatePlanetConfig({ ...DEFAULT_PLANET_CONFIG, tradingPost: { stockCapPerLevel: 0 } });
    expect(bad.some((e) => e.includes("tradingPost.stockCapPerLevel"))).toBe(true);
    const bad2 = validatePlanetConfig({ ...DEFAULT_PLANET_CONFIG, tradingPost: { unitsPerLevelPerTick: -1 } });
    expect(bad2.some((e) => e.includes("tradingPost.unitsPerLevelPerTick"))).toBe(true);
  });
});
