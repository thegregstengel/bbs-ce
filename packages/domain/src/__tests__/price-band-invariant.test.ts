/**
 * THE round-trip-loses invariant, swept across the FULL modifier matrix.
 *
 * Regression home for the v2.0.8 credit printer: the §4 faction bands are
 * buy-side only, so a combined buy multiplier of 0.8 (alignment) × 0.9 (guild)
 * = 0.72 sat BELOW the market's 0.90 sellFactor. Buying and selling the same
 * commodity at the same port returned +22.5% — at stardock / federation /
 * pirate / pirate_haven, all four of which are `pressureEligible: false`, so
 * trade pressure never damped it either.
 *
 * `market-catalog.test.ts` swept sell < buy on RAW engine prices with no
 * modifiers; `factions.test.ts` asserted the band multipliers in isolation.
 * Neither ever multiplied the two together. This file does — every archetype
 * in the shipped catalog × alignment −1000…1000 × guild off/on × both legs,
 * through the same `effectiveUnitPrices` path the trade transaction and the
 * quote sheet call. If a future band, coupon, or config knob ever inverts the
 * spread again, this test fails before it ships.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_MARKET_CATALOG } from "../market-catalog-defaults.js";
import { DEFAULT_FACTION_CONFIG } from "../factions.js";
import { portPriceModifiers } from "../factions.js";
import { effectiveUnitPrices, computeBuyTotals, computeSellTotals, taxRateFor } from "../index.js";

const catalog = DEFAULT_MARKET_CATALOG;
const ALIGNMENTS = [-1000, -750, -500, -300, -200, -100, 0, 100, 200, 300, 500, 750, 1000, 5000, -5000];
const GUILD = [0, 250, 500, 999, 1000, 10_000];
const PRESSURES = [0, 5_000, 20_000];

function statesFor(row: { anchorBuy: number; baselineStock: number; maxStock: number }) {
  return [0, Math.floor(row.baselineStock / 2), row.baselineStock, row.maxStock];
}

describe("§4 price bands × the market engine — no same-port round trip is ever profitable", () => {
  it("sell < buy at every (archetype, commodity, stock, pressure, alignment, guild)", () => {
    let checked = 0;
    const violations: string[] = [];
    for (const archetype of catalog.archetypes) {
      for (const alignment of ALIGNMENTS) {
        for (const guildStanding of GUILD) {
          const modifiers = portPriceModifiers(
            { alignment, guildStanding },
            archetype.key,
            DEFAULT_FACTION_CONFIG,
            catalog.tuning
          );
          for (const [commodity, row] of Object.entries(archetype.commodities)) {
            for (const stock of statesFor(row)) {
              for (const pressure of archetype.pressureEligible ? PRESSURES : [0]) {
                const { buy, sell } = effectiveUnitPrices({ ...row, stock }, pressure, modifiers, catalog.tuning);
                checked++;
                if (sell < buy && buy >= 1 && sell >= 1) continue;
                violations.push(
                  `${archetype.key}/${commodity} stock=${stock} pressure=${pressure} align=${alignment} guild=${guildStanding} → buy ${buy} / sell ${sell}`
                );
              }
            }
          }
        }
      }
    }
    expect(violations.slice(0, 10)).toEqual([]);
    expect(checked).toBeGreaterThan(5_000); // the sweep really ran
  });

  it("a same-port buy→sell round trip loses credits after tax and the port fee", () => {
    const units = 100;
    const losses: string[] = [];
    for (const archetype of catalog.archetypes) {
      const taxRate = taxRateFor(catalog.taxTable[archetype.key]!);
      for (const alignment of ALIGNMENTS) {
        for (const guildStanding of GUILD) {
          const modifiers = portPriceModifiers(
            { alignment, guildStanding },
            archetype.key,
            DEFAULT_FACTION_CONFIG,
            catalog.tuning
          );
          for (const row of Object.values(archetype.commodities)) {
            for (const stock of statesFor(row)) {
              const { buy, sell } = effectiveUnitPrices({ ...row, stock }, 0, modifiers, catalog.tuning);
              // Worst case for the house: the sell leg is quoted at the SAME
              // market state as the buy leg (stock movement only ever helps).
              const paid = computeBuyTotals(buy, units, taxRate, catalog.tuning.portFeePct).total;
              const received = computeSellTotals(sell, units, taxRate, catalog.tuning.portFeePct).total;
              if (received < paid) continue;
              losses.push(`${archetype.key} align=${alignment} guild=${guildStanding} stock=${stock} → paid ${paid} / got ${received}`);
            }
          }
        }
      }
    }
    expect(losses.slice(0, 10)).toEqual([]);
  });

  it("the pirate haven exploit is dead: the +22.5% equipment loop now loses", () => {
    const haven = catalog.archetypes.find((a) => a.key === "pirate_haven")!;
    const row = haven.commodities.equipment!;
    const paragon = portPriceModifiers({ alignment: -1000, guildStanding: 1000 }, "pirate_haven", DEFAULT_FACTION_CONFIG, catalog.tuning);
    const { buy, sell } = effectiveUnitPrices({ ...row, stock: row.baselineStock }, 0, paragon, catalog.tuning);
    expect(sell).toBeLessThan(buy);
    // The band still bites — a pirate paragon with Guild standing pays less
    // than a nobody does — it just can no longer dip under the sell price.
    const nobody = portPriceModifiers({ alignment: 0, guildStanding: 0 }, "pirate_haven", DEFAULT_FACTION_CONFIG, catalog.tuning);
    expect(effectiveUnitPrices({ ...row, stock: row.baselineStock }, 0, nobody, catalog.tuning).buy).toBeGreaterThan(buy);
  });

  it("the reported bands still multiply out to the combined multiplier (quotes never lie)", () => {
    for (const archetype of ["stardock", "pirate_haven", "federation", "merchant_exchange"]) {
      for (const alignment of ALIGNMENTS) {
        for (const guildStanding of GUILD) {
          const m = portPriceModifiers({ alignment, guildStanding }, archetype, DEFAULT_FACTION_CONFIG, catalog.tuning);
          expect(m.alignmentBuy * m.guildBuy).toBeCloseTo(m.buy, 10);
          expect(m.buy).toBeGreaterThanOrEqual(m.sell * catalog.tuning.sellFactor);
        }
      }
    }
  });
});
