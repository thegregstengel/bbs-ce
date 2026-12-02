/**
 * #490 — THE round-trip-loses invariant at EVERY LOT SIZE.
 *
 * `price-band-invariant.test.ts` proves sell < buy at one market state. That
 * was never enough: the trade transaction priced a whole lot at the PRE-trade
 * state, so a 2,500-unit buy priced "abundant" and the sell-back of the same
 * lot priced "scarce". swingMax 0.28 beat the 10% sell factor + 2% spread
 * once the Merchant Guild band applied, and same-port flipping printed up
 * to ~18k credits per 2 turns on prod (all six active captains had guild
 * standing ≥ 1,000).
 *
 * The fix prices every lot at its AVERAGE stock (`lotUnitPrice` /
 * `quoteTradeLot`, spec §4). This file walks the actual two-leg sequence —
 * leg 1 at the starting state, leg 2 at the state leg 1 left behind — through
 * the same `quoteTradeLot` call the trade transaction charges by, in BOTH
 * orders, for every shipped archetype × commodity × starting stock ×
 * pressure × lot size 1..maxStock × buy multiplier down to the
 * `minBuyMultiplier` floor, with taxes and fees at zero (the house's worst
 * case; the prod regression case uses the real tax table).
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_MARKET_CATALOG } from "../market-catalog-defaults.js";
import { DEFAULT_FACTION_CONFIG, portPriceModifiers } from "../factions.js";
import {
  effectiveUnitPrices,
  computeBuyTotals,
  computeSellTotals,
  minBuyMultiplier,
  quoteTradeLot,
  taxRateFor,
  type MarketTuningConfig,
} from "../index.js";

const catalog = DEFAULT_MARKET_CATALOG;
const ZERO_FEE: MarketTuningConfig = { ...catalog.tuning, portFeePct: 0 };

/** Every lot 1..100, then ~8% geometric steps to maxStock, plus real hull sizes. */
function lotSizes(max: number): number[] {
  const out = new Set<number>();
  for (let l = 1; l <= Math.min(100, max); l++) out.add(l);
  for (let l = 100; l < max; l = Math.ceil(l * 1.08)) out.add(l);
  for (const l of [1_620, 1_944, 2_000, 2_500, 5_000]) if (l <= max) out.add(l);
  out.add(max);
  return [...out].sort((a, b) => a - b);
}

function startStocks(row: { baselineStock: number; maxStock: number }): number[] {
  const { baselineStock: b, maxStock: m } = row;
  return [...new Set([0, 1, Math.floor(b / 4), Math.floor(b / 2), b, Math.floor((b + m) / 2), m - 1, m])].filter(
    (s) => s >= 0 && s <= m
  );
}

/** Real modifier sets (guild saturated, alignment extremes) plus the synthetic floor. */
function modifierSets(archetype: string): Array<{ label: string; buy: number; sell: number }> {
  const sets: Array<{ label: string; buy: number; sell: number }> = [];
  for (const alignment of [-1000, 0, 1000]) {
    for (const guildStanding of alignment === 0 ? [0, 1000] : [1000]) {
      const m = portPriceModifiers({ alignment, guildStanding }, archetype, DEFAULT_FACTION_CONFIG, catalog.tuning);
      sets.push({ label: `align=${alignment} guild=${guildStanding}`, buy: m.buy, sell: m.sell });
    }
  }
  // The clamp floor itself: no band, coupon or config can push the buy side lower.
  for (const sell of [1, 0.67]) {
    sets.push({ label: `floor sell=${sell}`, buy: minBuyMultiplier(sell, catalog.tuning), sell });
  }
  return sets;
}

interface Leg {
  side: "buy" | "sell";
}

function roundTrip(
  row: { anchorBuy: number; baselineStock: number; maxStock: number },
  stock: number,
  pressure: number,
  units: number,
  pressureEligible: boolean,
  modifiers: { buy: number; sell: number },
  taxRate: number,
  tuning: MarketTuningConfig,
  first: Leg["side"]
): number | null {
  const second = first === "buy" ? "sell" : "buy";
  if (first === "buy" && stock < units) return null;
  const leg1 = quoteTradeLot({ row: { ...row, stock, pressure }, side: first, units, pressureEligible, modifiers, taxRate, tuning });
  // Leg 2 buys back exactly what leg 1 sold — only possible if the port now holds it.
  if (second === "buy" && leg1.after.stock < units) return null;
  const leg2 = quoteTradeLot({ row: { ...row, ...leg1.after }, side: second, units, pressureEligible, modifiers, taxRate, tuning });
  const paid = first === "buy" ? leg1.totals.total : leg2.totals.total;
  const received = first === "buy" ? leg2.totals.total : leg1.totals.total;
  return received - paid;
}

describe("#490 same-port round trip loses credits at every lot size (lot-average quoting)", () => {
  it("buy→sell and sell→buy net < 0 ∀ archetype, commodity, stock, pressure, lot 1..maxStock, modifiers, tax", () => {
    let checked = 0;
    const violations: string[] = [];
    for (const archetype of catalog.archetypes) {
      const mods = modifierSets(archetype.key);
      for (const [commodity, row] of Object.entries(archetype.commodities)) {
        const lots = lotSizes(row.maxStock);
        for (const stock of startStocks(row)) {
          for (const pressure of archetype.pressureEligible ? [0, 5_000, 20_000] : [0]) {
            for (const m of mods) {
              // Zero tax AND zero fee is the house's worst case: buy totals are
              // ≥ subtotal and sell totals ≤ subtotal at any tax/fee, so a loss
              // here is a loss at every real rate (the regression below uses one).
              for (const units of lots) {
                for (const first of ["buy", "sell"] as const) {
                  if (first === "buy" && !row.sells) continue; // the port won't sell it to you
                  const net = roundTrip(row, stock, pressure, units, archetype.pressureEligible, m, 0, ZERO_FEE, first);
                  if (net === null) continue;
                  checked++;
                  if (net < 0) continue;
                  if (violations.length < 10) {
                    violations.push(
                      `${archetype.key}/${commodity} ${first}-first stock=${stock} pressure=${pressure} lot=${units} ${m.label} → net ${net}`
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(checked).toBeGreaterThan(200_000); // the sweep really ran
  }, 120_000);

  it("regression: the prod loop (blackmarket organics, guild 1000, lot 2,500) profited under pre-trade quoting and now loses", () => {
    const bm = catalog.archetypes.find((a) => a.key === "blackmarket")!;
    const row = bm.commodities.organics!;
    const m = portPriceModifiers({ alignment: 0, guildStanding: 1000 }, "blackmarket", DEFAULT_FACTION_CONFIG, catalog.tuning);
    const taxRate = taxRateFor(catalog.taxTable.blackmarket!);
    const fee = catalog.tuning.portFeePct;
    const units = 2_500;
    // Find a starting stock where the OLD rule (both legs at their own
    // pre-trade state) was net-positive — the bug, reproduced.
    let found: number | null = null;
    for (let stock = units; stock <= row.maxStock; stock += 250) {
      const buyOld = effectiveUnitPrices({ ...row, stock }, 0, m, catalog.tuning).buy;
      const sellOld = effectiveUnitPrices({ ...row, stock: stock - units }, 0, m, catalog.tuning).sell;
      const net = computeSellTotals(sellOld, units, taxRate, fee).total - computeBuyTotals(buyOld, units, taxRate, fee).total;
      if (net > 0) {
        found = stock;
        break;
      }
    }
    expect(found).not.toBeNull();
    const net = roundTrip(row, found!, 0, units, bm.pressureEligible, m, taxRate, catalog.tuning, "buy");
    expect(net).not.toBeNull();
    expect(net!).toBeLessThan(0);
  });

  it("postTradeState: buys draw stock down, sells clamp at maxStock, pressure only on eligible archetypes", () => {
    const row = { anchorBuy: 100, baselineStock: 1_000, maxStock: 2_000 };
    const m = { buy: 1, sell: 1 };
    const buy = quoteTradeLot({ row: { ...row, stock: 1_000, pressure: 10 }, side: "buy", units: 300, pressureEligible: true, modifiers: m, taxRate: 0, tuning: ZERO_FEE });
    expect(buy.after).toEqual({ stock: 700, pressure: 310 });
    const sell = quoteTradeLot({ row: { ...row, stock: 1_900, pressure: 10 }, side: "sell", units: 300, pressureEligible: false, modifiers: m, taxRate: 0, tuning: ZERO_FEE });
    expect(sell.after).toEqual({ stock: 2_000, pressure: 10 });
    // One unit at baseline moves the price by at most a credit — small lots stay ≈ the sheet.
    const sheet = effectiveUnitPrices({ ...row, stock: 1_000 }, 0, m, ZERO_FEE);
    const one = quoteTradeLot({ row: { ...row, stock: 1_000, pressure: 0 }, side: "buy", units: 1, pressureEligible: false, modifiers: m, taxRate: 0, tuning: ZERO_FEE });
    expect(one.unitPrice - sheet.buy).toBeLessThanOrEqual(1);
    expect(one.unitPrice).toBeGreaterThanOrEqual(sheet.buy);
  });
});
