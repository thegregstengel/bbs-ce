/**
 * Hybrid market pricing (design A1, REDESIGN — decided 2026-07-06).
 *
 * The archetype catalog supplies an ANCHOR price per (archetype, commodity);
 * live stock swings the effective price around it by at most `swingMax`
 * (±25–30%), and per-unit trade pressure stacks on top (ported from v1's
 * reworked #1171 model). The map stays legible — agri is always the cheap
 * organics source — but a bought-out port pays a premium and a flooded one
 * pays poorly. Drift-to-baseline restock (design A2) pulls stock home each
 * tick, so scarcity is real but temporary.
 *
 * All functions are pure; every tunable arrives as a parameter (catalog rows).
 */

export interface MarketTuning {
  /** Max fractional price swing from stock scarcity/abundance (0.25–0.30). */
  swingMax: number;
  /** Sell price as a fraction of effective buy price (v1: 0.9). */
  sellFactor: number;
  /** Pressure accumulated per unit traded (v1 #1171: 0.0001). */
  pressureRatePerUnit: number;
  /** Cap on the pressure buy multiplier (v1: 2.0 = +100%). */
  pressureCap: number;
}

export const DEFAULT_MARKET_TUNING: MarketTuning = {
  swingMax: 0.28,
  sellFactor: 0.9,
  pressureRatePerUnit: 0.0001,
  pressureCap: 2.0,
};

/**
 * Safety margin the BUY side keeps above the SELL side after every per-player
 * modifier (spec §10.1 round-trip-loses). `sellFactor` alone is not the
 * guarantee: any buy-side discount (faction alignment band, guild band, a
 * future coupon) eats straight into it, and a combined multiplier below
 * `sellFactor` inverts the spread into a same-port credit printer.
 */
export const MIN_ROUND_TRIP_SPREAD = 0.02;

/**
 * The lowest combined BUY multiplier that still leaves a port's sell price
 * below its buy price for the same player at the same market state. Every
 * buy-side discount is clamped here — see `portPriceModifiers` (factions §4).
 */
export function minBuyMultiplier(
  sellMultiplier: number,
  t: Pick<MarketTuning, "sellFactor"> = DEFAULT_MARKET_TUNING
): number {
  return sellMultiplier * t.sellFactor * (1 + MIN_ROUND_TRIP_SPREAD);
}

/**
 * Stock deviation in [-1, 1]: positive = scarce (stock below baseline),
 * negative = abundant (stock above baseline, up to maxStock).
 */
export function stockDeviation(stock: number, baseline: number, maxStock: number): number {
  if (baseline <= 0) return 0;
  if (stock <= baseline) {
    return Math.min(1, (baseline - stock) / baseline);
  }
  const headroom = Math.max(1, maxStock - baseline);
  return -Math.min(1, (stock - baseline) / headroom);
}

/** Pressure multiplier on buys: 1 + min(cap-1, pressure * rate). */
export function pressureMultiplier(pressureUnits: number, t: MarketTuning = DEFAULT_MARKET_TUNING): number {
  return 1 + Math.min(t.pressureCap - 1, Math.max(0, pressureUnits) * t.pressureRatePerUnit);
}

/** Effective price the player PAYS to buy one unit. */
export function buyPrice(
  anchorBuy: number,
  stock: number,
  baseline: number,
  maxStock: number,
  pressureUnits = 0,
  t: MarketTuning = DEFAULT_MARKET_TUNING
): number {
  const swung = anchorBuy * (1 + t.swingMax * stockDeviation(stock, baseline, maxStock));
  return Math.max(1, Math.floor(swung * pressureMultiplier(pressureUnits, t)));
}

/** Effective price the player RECEIVES selling one unit (inverse-swung: flooded ports pay less). */
export function sellPrice(
  anchorBuy: number,
  stock: number,
  baseline: number,
  maxStock: number,
  pressureUnits = 0,
  t: MarketTuning = DEFAULT_MARKET_TUNING
): number {
  const swung = anchorBuy * (1 + t.swingMax * stockDeviation(stock, baseline, maxStock));
  // Pressure divides the sell side (heavy selling depresses what ports pay).
  const pressured = swung / pressureMultiplier(pressureUnits, t);
  return Math.max(1, Math.floor(pressured * t.sellFactor));
}

/**
 * THE executed per-unit price pair for one (player, port, commodity) — the one
 * path the trade transaction and the quote sheet both read. Applies the
 * per-player modifiers and then enforces the round-trip-loses invariant at the
 * INTEGER level: after flooring, the sell price is always strictly below the
 * buy price at the same market state, so a same-port buy→sell round trip can
 * never turn a profit no matter how the bands are configured.
 */
export function effectiveUnitPrices(
  row: { anchorBuy: number; stock: number; baselineStock: number; maxStock: number },
  pressureUnits: number,
  modifiers: { buy: number; sell: number },
  t: MarketTuning = DEFAULT_MARKET_TUNING
): { buy: number; sell: number } {
  const { anchorBuy, stock, baselineStock, maxStock } = row;
  const sellAt = (pressure: number) =>
    Math.max(1, Math.floor(sellPrice(anchorBuy, stock, baselineStock, maxStock, pressure, t) * modifiers.sell));
  const sell = sellAt(pressureUnits);
  // The floor is the PRESSURE-FREE sell price at this stock (#490): pressure
  // only ever lowers the sell side, so this is ≥ `sell` here and ≥ the sell
  // price at this stock under ANY pressure. Flooring against the same-state
  // sell instead let extra pressure LOWER the buy price at the clamp, which
  // broke the cross-state round trip by a credit (sell→buy at net 0).
  // Keeps buy monotone: non-decreasing in pressure, non-increasing in stock.
  const buy = Math.max(
    1,
    Math.floor(buyPrice(anchorBuy, stock, baselineStock, maxStock, pressureUnits, t) * modifiers.buy),
    sellAt(0) + 1
  );
  return { buy, sell };
}

/** Drift-to-baseline restock (design A2): one tick's stock movement toward home. */
export function driftRestock(stock: number, baseline: number, ratePerTick: number): number {
  if (stock === baseline) return stock;
  const delta = Math.ceil(Math.abs(baseline - stock) * ratePerTick);
  return stock < baseline ? Math.min(baseline, stock + delta) : Math.max(baseline, stock - delta);
}

export type TradeSide = "buy" | "sell";

/**
 * The market state a trade of `units` LEAVES behind (spec §5): buys draw
 * stock down, sells push it up clamped at maxStock (the excess is
 * discarded), and pressure accrues per unit on eligible archetypes only.
 * `pressure` is the STORED value; ineligible archetypes keep theirs
 * untouched. The trade transaction writes exactly this state.
 */
export function postTradeState(
  row: { stock: number; maxStock: number; pressure: number },
  side: TradeSide,
  units: number,
  pressureEligible: boolean
): { stock: number; pressure: number } {
  const stock = side === "buy" ? Math.max(0, row.stock - units) : Math.min(row.maxStock, row.stock + units);
  return { stock, pressure: pressureEligible ? row.pressure + units : row.pressure };
}

/**
 * THE executed per-unit price for a whole lot (spec §4 quoting rule, #490):
 * one unit price for every unit, read at the lot's AVERAGE stock — halfway
 * between the stock before the trade and the stock `postTradeState` leaves
 * (the stock-slice integral of a linear swing, as one whole-transaction
 * price) — at the pressure BEFORE the trade (the lot's own pressure still
 * lands on the NEXT trade, spec §4 stage 2).
 *
 * Why: pricing a lot at the PRE-trade state let a big buy price "abundant"
 * and the sell-back of the same lot price "scarce"; with the guild band the
 * swing beat the spread and same-port flipping printed credits. Under the
 * average-state rule both legs of a same-port round trip read the SAME
 * stock: buy L at S prices at S − L/2 and leaves S − L; selling L back
 * prices at (S − L + S)/2 = S − L/2. At one stock, buy > sell at ANY
 * pressure (`effectiveUnitPrices` floors buy at the pressure-free sell + 1),
 * and the sell leg also carries the buy's pressure. Sell-first is the
 * mirror image (a maxStock clamp on the sell only moves the buy-back to a
 * scarcer, dearer stock). So §10.1 holds at every lot size, in both orders
 * — `round-trip-lot-invariant.test.ts` sweeps it.
 *
 * Pricing at the POST-trade end instead (the plan's first sketch) also
 * closes the loop but roughly doubles the cost to honest A→B lots — it
 * charges every unit the LAST unit's price.
 *
 * The trade transaction and `trade.quote` both call this — quote = charge.
 */
export function lotUnitPrice(
  row: { anchorBuy: number; stock: number; baselineStock: number; maxStock: number; pressure: number },
  side: TradeSide,
  units: number,
  pressureEligible: boolean,
  modifiers: { buy: number; sell: number },
  t: MarketTuning = DEFAULT_MARKET_TUNING
): { unitPrice: number; after: { stock: number; pressure: number } } {
  const after = postTradeState(row, side, units, pressureEligible);
  // Average stock over the lot; pre-trade pressure (a second ~15% hit per
  // 1,500 units on the lot itself would gut honest big-hull runs).
  const averageStock = (row.stock + after.stock) / 2;
  const prices = effectiveUnitPrices({ ...row, stock: averageStock }, pressureEligible ? row.pressure : 0, modifiers, t);
  return { unitPrice: side === "buy" ? prices.buy : prices.sell, after };
}
