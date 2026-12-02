/**
 * commodityVolumes — THE volume map for used-holds math (v2.1.1 bug fix).
 * A map built from market commodities alone priced contraband lots at
 * volume 1 while the smuggling buy path charged the mapsTo volume, so the
 * ship screen said "holds free" while the fence said "full".
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_CONTRABAND_CATALOG, DEFAULT_MARKET_CATALOG, commodityVolumes } from "../index.js";

describe("commodityVolumes", () => {
  it("carries every market commodity at its own volume", () => {
    const volumes = commodityVolumes(DEFAULT_MARKET_CATALOG, DEFAULT_CONTRABAND_CATALOG);
    for (const c of DEFAULT_MARKET_CATALOG.commodities) {
      expect(volumes[c.key]).toBe(c.volumePerUnit);
    }
  });

  it("prices every contraband key at its mapsTo commodity's volume", () => {
    const volumes = commodityVolumes(DEFAULT_MARKET_CATALOG, DEFAULT_CONTRABAND_CATALOG);
    for (const row of DEFAULT_CONTRABAND_CATALOG.rows) {
      const honest = DEFAULT_MARKET_CATALOG.commodities.find((c) => c.key === row.mapsTo)!;
      expect(volumes[row.key]).toBe(honest.volumePerUnit);
    }
    // The launch catalog's regression case: stolen_equipment rides equipment (vol 2).
    expect(volumes.stolen_equipment).toBe(volumes.equipment);
    expect(volumes.stolen_equipment).toBeGreaterThan(1);
  });

  it("works without a contraband catalog (market keys only)", () => {
    const volumes = commodityVolumes(DEFAULT_MARKET_CATALOG);
    expect(volumes.equipment).toBe(2);
    expect(volumes.stolen_equipment).toBeUndefined();
  });
});
