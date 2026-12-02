/**
 * Market catalog — the typed shape of the game_config rows the market spec
 * (docs/specs/market-spec--v1.0--2026-07-08.md) defines, plus the validation
 * invariants that guard catalog edits (spec §10.4/§10.7) and the pure
 * generation helper that turns an archetype row into port stock.
 *
 * VALUES live in game_config (seeded from DEFAULT_MARKET_CATALOG); these are
 * the one copy of the SHAPES and RULES.
 */
import { DEFAULT_MARKET_TUNING, lotUnitPrice, type MarketTuning, type TradeSide } from "./market.js";

export interface CommodityRow {
  key: string;
  name: string;
  /** Cargo volume per unit (spec §2: equipment = 2). */
  volumePerUnit: number;
  tags: string[];
}

export interface ArchetypeCommodityRow {
  /** Player-buy direction gate; buys (player→port) are always open. */
  sells: boolean;
  anchorBuy: number;
  baselineStock: number;
  maxStock: number;
}

export interface PortArchetypeRow {
  key: string;
  name: string;
  /** Underworld ports (blackmarket/pirate) undercut specialists by design —
   * exempt from the specialist-cheapest ordering invariant. */
  underworld: boolean;
  pressureEligible: boolean;
  /** Fraction of the stock-to-baseline gap recovered per 4h tick (spec §5). */
  restockRatePerTick: number;
  services: string[];
  commodities: Record<string, ArchetypeCommodityRow>;
}

export interface TaxRow {
  rate: number;
}

export interface MarketTuningConfig extends MarketTuning {
  /** Pressure units recovered per idle tick (spec §5). */
  pressureDecayPerTick: number;
  /** Flat port fee both directions (spec §7). */
  portFeePct: number;
}

export interface MarketCatalog {
  commodities: CommodityRow[];
  archetypes: PortArchetypeRow[];
  taxTable: Record<string, TaxRow>;
  tuning: MarketTuningConfig;
}

/**
 * Catalog validation (spec §10.4, §10.7). Returns human-readable errors;
 * empty = valid. Runs on every config load and in the admin editor's
 * validate→diff→publish flow.
 */
export function validateMarketCatalog(catalog: MarketCatalog): string[] {
  const errors: string[] = [];
  const commodityKeys = new Set(catalog.commodities.map((c) => c.key));

  for (const c of catalog.commodities) {
    if (c.volumePerUnit < 1) errors.push(`commodity ${c.key}: volumePerUnit must be >= 1`);
  }

  for (const a of catalog.archetypes) {
    for (const key of commodityKeys) {
      if (!a.commodities[key]) errors.push(`archetype ${a.key}: missing commodity row for ${key}`);
    }
    for (const [key, row] of Object.entries(a.commodities)) {
      if (!commodityKeys.has(key)) errors.push(`archetype ${a.key}: unknown commodity ${key}`);
      if (row.anchorBuy < 1) errors.push(`archetype ${a.key}/${key}: anchorBuy must be >= 1`);
      if (row.baselineStock < 0 || row.baselineStock > row.maxStock) {
        errors.push(`archetype ${a.key}/${key}: baselineStock must be in [0, maxStock]`);
      }
    }
    if (a.restockRatePerTick <= 0 || a.restockRatePerTick > 1) {
      errors.push(`archetype ${a.key}: restockRatePerTick must be in (0, 1]`);
    }
  }

  // Tax table ↔ archetypes, bidirectional (the v1 #1040 kill shot).
  const archetypeKeys = new Set(catalog.archetypes.map((a) => a.key));
  for (const key of Object.keys(catalog.taxTable)) {
    if (!archetypeKeys.has(key)) errors.push(`tax_tables: unknown archetype ${key}`);
  }
  for (const key of archetypeKeys) {
    if (!(key in catalog.taxTable)) errors.push(`tax_tables: missing row for archetype ${key}`);
  }

  // Specialist-cheapest ordering: a commodity's cheapest LAWFUL seller must be
  // a port that specializes in it (sells a strict subset). Underworld ports
  // are exempt — the fence undercutting everyone is the design.
  for (const key of commodityKeys) {
    const lawfulSellers = catalog.archetypes.filter((a) => !a.underworld && a.commodities[key]?.sells);
    if (lawfulSellers.length === 0) continue;
    const cheapest = lawfulSellers.reduce((min, a) =>
      a.commodities[key]!.anchorBuy < min.commodities[key]!.anchorBuy ? a : min
    );
    const sellsEverything = catalog.commodities.every((c) => cheapest.commodities[c.key]?.sells);
    if (lawfulSellers.length > 1 && sellsEverything) {
      errors.push(
        `ordering: cheapest lawful ${key} seller (${cheapest.key}) is a generalist — a specialist must own the discount`
      );
    }
  }

  const t = catalog.tuning;
  if (t.swingMax <= 0 || t.swingMax >= 1) errors.push("tuning: swingMax must be in (0, 1)");
  if (t.sellFactor <= 0 || t.sellFactor >= 1) errors.push("tuning: sellFactor must be in (0, 1)");
  if (t.pressureCap < 1) errors.push("tuning: pressureCap must be >= 1");
  if (t.portFeePct < 0 || t.portFeePct >= 1) errors.push("tuning: portFeePct must be in [0, 1)");

  return errors;
}

/** Effective tax rate for a player at an archetype (role/ship reductions apply later, floor 0). */
/**
 * THE off-market price anchor: the `standard` (Trading Port) archetype's
 * anchorBuy per commodity. Anything priced away from a port — NPC trader
 * manifests, loot ordering — derives from this, so a catalog edit moves every
 * derived price and no constant mirror can drift.
 */
export function standardAnchors(catalog: MarketCatalog): Record<string, { name: string; anchorBuy: number }> {
  const standard = catalog.archetypes.find((a) => a.key === "standard");
  if (!standard) return {};
  const names = new Map(catalog.commodities.map((c) => [c.key, c.name]));
  return Object.fromEntries(
    Object.entries(standard.commodities).map(([key, row]) => [key, { name: names.get(key) ?? key, anchorBuy: row.anchorBuy }])
  );
}

/**
 * The port's tax rate less any reductions, floored at zero. One rate for every
 * captain: alignment moves PRICES at faction ports (portPriceModifiers), not
 * tax. A stored `tax_tables` row that still carries the retired
 * `pirateFactionRate` key is read fine — the key is ignored.
 */
export function taxRateFor(tax: TaxRow, reductions = 0): number {
  return Math.max(0, tax.rate - reductions);
}

export interface TradeTotals {
  subtotal: number;
  tax: number;
  fee: number;
  /** Buy: what the player pays. Sell: what the player receives. */
  total: number;
}

export function computeBuyTotals(unitPrice: number, units: number, taxRate: number, feePct: number): TradeTotals {
  const subtotal = unitPrice * units;
  const tax = Math.floor(subtotal * taxRate);
  const fee = Math.floor(subtotal * feePct);
  return { subtotal, tax, fee, total: subtotal + tax + fee };
}

export function computeSellTotals(unitPrice: number, units: number, taxRate: number, feePct: number): TradeTotals {
  const subtotal = unitPrice * units;
  const tax = Math.floor(subtotal * taxRate);
  const fee = Math.floor(subtotal * feePct);
  return { subtotal, tax, fee, total: Math.max(0, subtotal - tax - fee) };
}

/**
 * A whole trade, priced and totalled — the ONE function the trade
 * transaction charges by and `trade.quote` shows (#490). The unit price is
 * `lotUnitPrice` (lot-average stock); `after` is the stock/pressure the
 * transaction writes.
 */
export function quoteTradeLot(input: {
  row: { anchorBuy: number; stock: number; baselineStock: number; maxStock: number; pressure: number };
  side: TradeSide;
  units: number;
  pressureEligible: boolean;
  modifiers: { buy: number; sell: number };
  taxRate: number;
  tuning: MarketTuningConfig;
}): { unitPrice: number; totals: TradeTotals; after: { stock: number; pressure: number } } {
  const { unitPrice, after } = lotUnitPrice(input.row, input.side, input.units, input.pressureEligible, input.modifiers, input.tuning);
  const totals =
    input.side === "buy"
      ? computeBuyTotals(unitPrice, input.units, input.taxRate, input.tuning.portFeePct)
      : computeSellTotals(unitPrice, input.units, input.taxRate, input.tuning.portFeePct);
  return { unitPrice, totals, after };
}

/**
 * Weighted-average cost basis after acquiring more of a lot (per-unit credits,
 * rounded). `addedCost` is the TRUE acquisition cost of the new units —
 * subtotal + tax + fee on a buy — so basis reflects what was actually paid.
 * Sells never call this: selling at any price leaves the survivors' basis
 * unchanged. Zero-unit results are impossible at call sites (units > 0).
 */
export function blendAvgCost(existingUnits: number, existingAvgCost: number, addedUnits: number, addedCost: number): number {
  return Math.round((existingUnits * existingAvgCost + addedCost) / (existingUnits + addedUnits));
}

/**
 * THE reference price for a player trading post, per commodity.
 *
 * A post has no catalog row of its own — `market-catalog-defaults.ts` says so
 * explicitly ("trading_post is deliberately absent … owner-stocked sells,
 * host-region anchors — needs that machinery"). The machinery was never
 * built, and three call sites independently reached for
 * `Math.max(...archetypes.map(a => a.commodities[c]?.anchorBuy))` as a
 * stand-in.
 *
 * That maximum is always a `sells: false` row — the PREMIUM a specialist pays
 * to acquire what it cannot produce (agri equipment 850, mining organics 240).
 * Using it as a SALE anchor made the NPC pass mint 765/unit for equipment the
 * cheapest port sells at 300, with no counterparty debited and no stock decay,
 * and it priced the player-facing shelf 27.5% ABOVE the port in the same
 * sector while the client advertised "10% below standard".
 *
 * The anchor here is the MARKET FLOOR: the cheapest anchor among archetypes
 * that actually SELL the commodity, swung all the way down by `swingMax` —
 * i.e. the lowest price at which the good can be bought ANYWHERE, in the most
 * glutted state the market permits.
 *
 * Taking merely the cheapest anchor is not enough, and a test pins why: a port
 * drowning in a commodity sells it BELOW its own anchor, so the cheapest-anchor
 * version still left a ~12% launder against a glutted port. Anchoring on the
 * floor makes the guarantee hold for any `priceFactor < 1` rather than relying
 * on someone noticing the interaction with market tuning later.
 *
 * The result: routing port-bought cargo through a post always loses, and only
 * genuine planet production earns — which is what the planet-economy doc
 * already claimed was happening.
 *
 * Returns 0 when nothing sells the commodity; callers treat that as "no
 * market" and refuse, rather than inventing a price.
 */
export function tradingPostAnchor(
  catalog: Pick<MarketCatalog, "archetypes"> & { tuning?: Pick<MarketTuning, "swingMax"> },
  commodity: string
): number {
  let cheapest = 0;
  for (const archetype of catalog.archetypes) {
    const row = archetype.commodities[commodity];
    if (!row?.sells) continue;
    if (cheapest === 0 || row.anchorBuy < cheapest) cheapest = row.anchorBuy;
  }
  if (cheapest === 0) return 0;
  const swingMax = catalog.tuning?.swingMax ?? DEFAULT_MARKET_TUNING.swingMax;
  return Math.max(1, Math.floor(cheapest * (1 - swingMax)));
}

export interface PortStockSeed {
  commodity: string;
  sells: boolean;
  stock: number;
  baselineStock: number;
  maxStock: number;
  anchorBuy: number;
  anchorSell: number;
}

/**
 * Generation-time stock rows for a new port of `archetype` (spec §3 sizing;
 * S1.4's generator and today's fixtures share this one copy). anchorSell is
 * denormalized for reads: the same-state sell price at baseline stock.
 */
export function initialPortStock(
  archetype: PortArchetypeRow,
  tuning: MarketTuningConfig,
  scale: { stockMultiplier?: number; capacityMultiplier?: number } = {}
): PortStockSeed[] {
  const stockMult = scale.stockMultiplier ?? 1;
  const capMult = scale.capacityMultiplier ?? 1;
  return Object.entries(archetype.commodities).map(([commodity, row]) => {
    const maxStock = Math.max(1, Math.round(row.maxStock * capMult));
    const baselineStock = Math.min(maxStock, Math.max(0, Math.round(row.baselineStock * stockMult)));
    return {
      commodity,
      sells: row.sells,
      stock: baselineStock,
      baselineStock,
      maxStock,
      anchorBuy: row.anchorBuy,
      anchorSell: Math.max(1, Math.floor(row.anchorBuy * tuning.sellFactor)),
    };
  });
}
