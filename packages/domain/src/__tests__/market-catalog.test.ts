/** Market catalog invariants — spec §10 golden tests (domain half). */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_MARKET_TUNING,
  blendAvgCost,
  buyPrice,
  sellPrice,
  computeBuyTotals,
  computeSellTotals,
  driftRestock,
  initialPortStock,
  taxRateFor,
  validateMarketCatalog,
  type MarketCatalog,
} from "../index.js";

const catalog = DEFAULT_MARKET_CATALOG;

describe("launch catalog validity (spec §10.4, §10.7)", () => {
  it("validates clean", () => {
    expect(validateMarketCatalog(catalog)).toEqual([]);
  });

  /**
   * Banking sits at the four archetypes that have always had it — the three
   * starports plus the plain Federation Port.
   *
   * Removing it from `federation` was built (#220) and then REVERTED: the
   * goal was only ever to kill the duplicate teller in sector 0, which the
   * client fixes in #217/#221 did. Taking the service away was a design
   * change nobody wanted, and it would have hit the commonest port in
   * fed_core/fed_space on the next galaxy generated.
   *
   * Pinned as a whole-catalog assertion, not a single `toContain`, so
   * changing WHERE the galaxy banks — in either direction — has to come past
   * this line deliberately.
   */
  it("banking sits at the three starports and the Federation Port", () => {
    const banks = catalog.archetypes.filter((a) => a.services.includes("banking")).map((a) => a.key);
    expect(banks.sort()).toEqual(["federation", "merchant_exchange", "pirate_haven", "stardock"]);
  });

  it("catches a missing tax row (the #1040 class)", () => {
    const broken: MarketCatalog = { ...catalog, taxTable: { ...catalog.taxTable } };
    delete (broken.taxTable as Record<string, unknown>).agri;
    expect(validateMarketCatalog(broken)).toContain("tax_tables: missing row for archetype agri");
  });

  it("catches a generalist undercutting the specialist", () => {
    const broken = structuredClone(catalog);
    broken.archetypes.find((a) => a.key === "standard")!.commodities.organics!.anchorBuy = 50; // below agri's 75
    expect(validateMarketCatalog(broken).some((e) => e.startsWith("ordering:"))).toBe(true);
  });

  it("is designed-for-N: a synthetic 4th commodity is config-only (spec §10.8)", () => {
    const extended = structuredClone(catalog);
    extended.commodities.push({ key: "luxuries", name: "Luxuries", volumePerUnit: 3, tags: [] });
    for (const a of extended.archetypes) {
      a.commodities.luxuries = { sells: a.key === "standard", anchorBuy: 1200, baselineStock: 500, maxStock: 1000 };
    }
    expect(validateMarketCatalog(extended)).toEqual([]);
    // The pricing engine takes the new rows without modification.
    const row = extended.archetypes.find((a) => a.key === "standard")!.commodities.luxuries!;
    expect(buyPrice(row.anchorBuy, 500, 500, 1000)).toBe(1200); // baseline = anchor exactly (§10.2)
  });
});

describe("worked example from spec §4 (agri organics, anchor 75, baseline 30k/max 60k)", () => {
  const agri = catalog.archetypes.find((a) => a.key === "agri")!.commodities.organics!;

  it("fresh port: buy 75, sell 67", () => {
    expect(agri).toMatchObject({ anchorBuy: 75, baselineStock: 30_000, maxStock: 60_000 });
    expect(buyPrice(75, 30_000, 30_000, 60_000)).toBe(75);
    expect(sellPrice(75, 30_000, 30_000, 60_000)).toBe(67);
  });

  it("depleted to 6k: buy 91, sell 82", () => {
    expect(buyPrice(75, 6_000, 30_000, 60_000)).toBe(91);
    expect(sellPrice(75, 6_000, 30_000, 60_000)).toBe(82);
  });

  it("plus 12k pressure: buy 183, sell 41 (pressure capped at ×2)", () => {
    expect(buyPrice(75, 6_000, 30_000, 60_000, 12_000)).toBe(183);
    expect(sellPrice(75, 6_000, 30_000, 60_000, 12_000)).toBe(41);
  });
});

describe("price invariants (spec §10.1-10.3)", () => {
  it("sell < buy at identical state across the whole catalog (no single-port round-trip profit)", () => {
    for (const a of catalog.archetypes) {
      for (const row of Object.values(a.commodities)) {
        for (const stock of [0, row.baselineStock / 2, row.baselineStock, row.maxStock]) {
          for (const pressure of [0, 5_000, 20_000]) {
            const buy = buyPrice(row.anchorBuy, stock, row.baselineStock, row.maxStock, pressure);
            const sell = sellPrice(row.anchorBuy, stock, row.baselineStock, row.maxStock, pressure);
            expect(sell).toBeLessThan(buy);
            expect(buy).toBeLessThanOrEqual(Math.ceil(row.anchorBuy * 1.28 * 2));
            expect(sell).toBeGreaterThanOrEqual(1);
          }
        }
      }
    }
  });

  it("specialty economics hold: agri organics swing-max < standard swing-min", () => {
    expect(buyPrice(75, 0, 30_000, 60_000)).toBeLessThan(buyPrice(135, 15_000 / 2 + 7_500, 7_500, 15_000));
    expect(buyPrice(75, 0, 30_000, 60_000)).toBe(96);
  });

  it("drift converges from both directions without overshoot (spec §10.3)", () => {
    let depleted = 1_000;
    let overfilled = 55_000;
    for (let tick = 0; tick < 100; tick++) {
      depleted = driftRestock(depleted, 30_000, 0.15);
      overfilled = driftRestock(overfilled, 30_000, 0.15);
    }
    expect(depleted).toBe(30_000);
    expect(overfilled).toBe(30_000);
    // stardock (rate 1.0) returns home in one tick
    expect(driftRestock(1, 500_000, 1.0)).toBe(500_000);
  });
});

describe("taxes and totals (spec §7)", () => {
  it("charges one federation rate, less reductions, floored at zero", () => {
    const fed = catalog.taxTable.federation!;
    expect(taxRateFor(fed)).toBe(0.05);
    expect(taxRateFor(fed, 0.02)).toBeCloseTo(0.03);
    expect(taxRateFor({ rate: 0.01 }, 0.05)).toBe(0); // floor 0
  });

  it("ignores a stored row that still carries the retired pirateFactionRate key", () => {
    const stored = { rate: 0.05, pirateFactionRate: 0.07 } as { rate: number };
    expect(taxRateFor(stored)).toBe(0.05);
  });

  it("buy adds tax+fee, sell subtracts, both floored", () => {
    expect(computeBuyTotals(100, 10, 0.05, 0.01)).toEqual({ subtotal: 1000, tax: 50, fee: 10, total: 1060 });
    expect(computeSellTotals(100, 10, 0.05, 0.01)).toEqual({ subtotal: 1000, tax: 50, fee: 10, total: 940 });
    expect(computeSellTotals(100, 1, 0.6, 0.5).total).toBe(0); // clamped, never negative
  });
});

describe("cost basis (blendAvgCost)", () => {
  it("weights by units and rounds — the true acquisition cost drives the blend", () => {
    // Fresh lot: 10 units acquired for 787 all-in → 79/unit (78.7 rounds up).
    expect(blendAvgCost(0, 0, 10, 787)).toBe(79);
    // Blend a pricier leg in: (10×79 + 1390) / 20 = 109.
    expect(blendAvgCost(10, 79, 10, 1390)).toBe(109);
    // Weighted, not averaged: 90 units @ 10 + 10 units costing 1000 → round(19) not 55.
    expect(blendAvgCost(90, 10, 10, 1000)).toBe(19);
    // Free acquisitions dilute the basis toward zero.
    expect(blendAvgCost(10, 100, 10, 0)).toBe(50);
  });
});

describe("initialPortStock (spec §3 sizing)", () => {
  it("seeds baseline stock, sized 0.5×max sold / 0.25×max buy-only, anchorSell = 0.9×anchorBuy", () => {
    const agri = catalog.archetypes.find((a) => a.key === "agri")!;
    const rows = initialPortStock(agri, catalog.tuning);
    const byKey = Object.fromEntries(rows.map((r) => [r.commodity, r]));
    expect(byKey.organics).toMatchObject({ sells: true, stock: 30_000, baselineStock: 30_000, maxStock: 60_000, anchorBuy: 75, anchorSell: 67 });
    expect(byKey.fuel).toMatchObject({ sells: false, stock: 2_000, maxStock: 8_000 }); // 0.25 buffer
  });

  it("applies admin scale multipliers", () => {
    const std = catalog.archetypes.find((a) => a.key === "standard")!;
    const rows = initialPortStock(std, catalog.tuning, { stockMultiplier: 2, capacityMultiplier: 2 });
    const fuel = rows.find((r) => r.commodity === "fuel")!;
    expect(fuel.maxStock).toBe(40_000);
    expect(fuel.baselineStock).toBe(20_000);
  });
});
