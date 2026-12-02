/**
 * Trade repository — market spec v1.0 §6 trade flow over @bbs/db.
 * One transaction per trade: player row + port_stock row locked FOR UPDATE,
 * whole-transaction quoting at the lot-average stock (spec §4, #490 —
 * domain `quoteTradeLot`, the same call trade.quote shows), catalog
 * data from game_config (repos/config.ts).
 *
 * Dormant hooks (their modules): contraband detection (smuggling), owner cut
 * (planets/capture), cloak-break (ship),
 * role/ship tax reductions (progression/ship — reductions=0 today).
 * Booster multipliers are LIVE (2026-09-29): XP via applyXpGain, the Credit
 * Booster on sell-side profit (domain boosters.ts).
 */
import { and, eq, sql } from "drizzle-orm";
import { corps, outboxEvents, players, ports, sectors, shipCargo, ships, type Db } from "@bbs/db";
import {
  blendAvgCost,
  commodityVolumes,
  effectiveUnitPrices,
  heldPortTaxRate,
  heldPortTaxSkim,
  hasCostBasis,
  creditBoostBonus,
  effectiveHoldsOf,
  playerAlignmentFaction,
  portPriceModifiers,
  quoteTradeLot,
  taxRateFor,
  toCorpAlignment,
  traderTaxReduction,
  tradeLegXpBase,
  TRADE_XP_VOLUME_DIVISOR,
  type CaptureConfig,
  type CorpAlignmentConfig,
  type FactionConfig,
  type MarketCatalog,
  type PortPriceModifiers,
  type RolesConfig,
  type ShipCatalog,
  type TradeSide,
  type TradeTotals,
} from "@bbs/domain";
import { portStock } from "@bbs/db";
import type { PlayerRow } from "./players.js";
import { spendTurns } from "./turns.js";
import { breakCloak } from "./items.js";
import {
  getCaptureConfig,
  getCorpAlignmentConfig,
  getFactionConfig,
  getProgressionConfig,
  getRolesConfig,
  getSmugglingConfig,
} from "./config.js";
import { dispatchEventAction } from "./events.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import { recordCreditFlow } from "@bbs/jobs";
import { assertDockedForMutation, assertDockedForQuery } from "./docking.js";
import { recordChartPrices } from "./chart.js";

export const TRADE_TURN_COST = 1;
/** v1: player XP = floor(total / 500) × galaxy multiplier (multiplier via caller). One copy: domain season-ruleset.ts. */
export const TRADE_XP_DIVISOR = TRADE_XP_VOLUME_DIVISOR;

export class TradeError extends Error {
  constructor(
    public readonly code:
      | "NO_SUCH_PORT"
      | "NOT_AT_PORT"
      | "PORT_DESTROYED"
      | "UNKNOWN_COMMODITY"
      | "NOT_SOLD_HERE"
      | "INSUFFICIENT_STOCK"
      | "INSUFFICIENT_CARGO"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_HOLDS"
      | "NO_ACTIVE_SHIP",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

interface TradeContext {
  player: PlayerRow;
  port: typeof ports.$inferSelect;
  stockRow: typeof portStock.$inferSelect;
  ship: typeof ships.$inferSelect;
}

/** Shared preamble: lock player, resolve+check port, lock the stock row, resolve ship. */
async function loadTradeContext(
  tx: Tx,
  input: { playerId: string; portId: string; commodity: string },
  catalog: MarketCatalog
): Promise<TradeContext> {
  const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
  if (!player || player.leftAt) throw new TradeError("NOT_AT_PORT", "You are not in an active season");

  if (!catalog.commodities.some((c) => c.key === input.commodity)) {
    throw new TradeError("UNKNOWN_COMMODITY", `Unknown commodity: ${input.commodity}`);
  }

  const [port] = await tx
    .select()
    .from(ports)
    .where(and(eq(ports.id, input.portId), eq(ports.galaxyId, player.galaxyId)))
    .limit(1);
  if (!port) throw new TradeError("NO_SUCH_PORT", "No such port");
  if (port.destroyed) throw new TradeError("PORT_DESTROYED", "This port has been destroyed");
  if (port.sectorNumber !== player.sectorNumber) {
    throw new TradeError("NOT_AT_PORT", "You must be in the port's sector to trade");
  }

  const [stockRow] = await tx
    .select()
    .from(portStock)
    .where(and(eq(portStock.portId, port.id), eq(portStock.commodity, input.commodity)))
    .for("update");
  if (!stockRow) throw new TradeError("UNKNOWN_COMMODITY", "This port does not trade that commodity");

  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  if (!ship) throw new TradeError("NO_ACTIVE_SHIP", "No active ship");

  return { player, port, stockRow, ship };
}

/**
 * Held-port tax nudges (spec §3.3): members half, others +levy; base otherwise.
 * The trader-branch role perk (meta-social spec §6) rides taxRateFor's
 * reductions slot — THE single consumption site, quotes included.
 *
 * Corp alignment spec §5.3 adds ONE term to the non-member branch: the levy
 * is waived for a trader on the holder's side and raised to `hostileLevyPp`
 * for one on the opposite side. Side is the trader's PERSONAL alignment
 * (`playerAlignmentFaction` — the shipped ±300 classifier), never their
 * corp, so there is nothing to banner-shop.
 */
async function effectiveTaxRate(
  tx: Tx | Db,
  ctx: Pick<TradeContext, "player" | "port">,
  catalog: MarketCatalog,
  capture: CaptureConfig | null,
  roles: RolesConfig,
  corpAlignment: CorpAlignmentConfig | null
): Promise<number> {
  const reduction = traderTaxReduction(roles, ctx.player.stats as Record<string, number>);
  const base = taxRateFor(catalog.taxTable[ctx.port.archetype]!, reduction);
  if (!capture || !ctx.port.ownerCorpId) return base;
  const isMember = ctx.player.corpId === ctx.port.ownerCorpId;
  if (isMember || !corpAlignment?.enabled) return heldPortTaxRate(capture, base, isMember);
  const [holder] = await tx
    .select({ alignment: corps.alignment })
    .from(corps)
    .where(eq(corps.id, ctx.port.ownerCorpId))
    .limit(1);
  return heldPortTaxRate(capture, base, false, {
    holderBanner: toCorpAlignment(holder?.alignment),
    traderSide: playerAlignmentFaction(ctx.player.alignment),
    config: corpAlignment,
  });
}

/** Route the holding corp's skim inside the trade tx; the rest burns. */
async function skimToHolder(tx: Tx, ctx: TradeContext, capture: CaptureConfig | null, tax: number): Promise<void> {
  if (!capture || !ctx.port.ownerCorpId || tax <= 0) return;
  const skim = heldPortTaxSkim(capture, tax);
  if (skim <= 0) return;
  const [corp] = await tx.select().from(corps).where(eq(corps.id, ctx.port.ownerCorpId)).for("update");
  if (corp) {
    await tx.update(corps).set({ bankCredits: corp.bankCredits + skim }).where(eq(corps.id, corp.id));
    // Ledger (#332): the full tax is a trade_tax sink; the holder's cut comes back as a faucet.
    await recordCreditFlow(tx, { galaxyId: corp.galaxyId, category: "port_tax_skim", amount: skim });
  }
}

function archetypeOf(catalog: MarketCatalog, key: string) {
  const archetype = catalog.archetypes.find((a) => a.key === key);
  if (!archetype) throw new TradeError("NO_SUCH_PORT", `Port archetype ${key} is not in the catalog`);
  return archetype;
}

/** §4 pricing: THE one modifier path (alignment band + guild band) for a trade context. */
export function priceModifiersFor(
  player: PlayerRow,
  archetype: string,
  factions: FactionConfig,
  tuning: MarketCatalog["tuning"]
): PortPriceModifiers {
  const guildStanding = ((player.standing ?? {}) as Record<string, number>).guild ?? 0;
  return portPriceModifiers({ alignment: player.alignment, guildStanding }, archetype, factions, tuning);
}

async function cargoOf(tx: Tx, shipId: string) {
  return tx.select().from(shipCargo).where(eq(shipCargo.shipId, shipId));
}

function cargoVolume(volumes: Record<string, number>, cargo: Array<{ commodity: string; units: number }>): number {
  return cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
}

async function finishTrade(
  tx: Tx,
  ctx: TradeContext,
  input: {
    side: "buy" | "sell";
    commodity: string;
    units: number;
    unitPrice: number;
    totals: TradeTotals;
    profit?: number;
    /** Sell legs (#491): false when the sold lot had no recorded cost basis. */
    costBasisKnown?: boolean;
  },
  creditsDelta: number,
  xpMultiplier: number,
  now: Date,
  turnCost?: number
): Promise<PlayerRow> {
  const { player } = ctx;
  const progression = await getProgressionConfig(tx as never, player.galaxyId);
  const factions = await getFactionConfig(tx as never, player.galaxyId);
  // #384: the galaxy's pinned rule — volume (both legs, the live season) or
  // realised profit on the sell leg only (seasons created from W4 on).
  const gain = applyXpGain(
    player,
    tradeLegXpBase(progression, {
      side: input.side,
      subtotal: input.totals.subtotal,
      ...(input.profit !== undefined ? { profit: input.profit } : {}),
      ...(input.costBasisKnown !== undefined ? { costBasisKnown: input.costBasisKnown } : {}),
    }),
    "trade",
    progression,
    xpMultiplier,
    now
  );
  await recordXpDaily(tx as never, {
    galaxyId: player.galaxyId,
    playerId: player.id,
    source: "trade",
    gained: gain.gained,
  });
  const stats = { ...(player.stats as Record<string, number>) };
  stats.tradesCompleted = (stats.tradesCompleted ?? 0) + 1;
  // #427: a sell that cleared its cost basis — the onboarding "sell for a
  // profit" step and the console's first-session funnel read this.
  if (input.side === "sell" && (input.profit ?? 0) > 0) stats.profitableSells = (stats.profitableSells ?? 0) + 1;
  // Merchant Guild standing: earned per honest trade leg (factions spec §1/§3).
  const standing = { ...((player.standing ?? {}) as Record<string, number>) };
  standing.guild = (standing.guild ?? 0) + factions.standingRewards.guildTradeLeg;

  await breakCloak(tx, player.id); // trading drops the cloak (v1 #815)
  await dispatchEventAction(tx, player, input.side === "buy" ? "cargo_pickup" : "trade_complete", {
    location: ctx.port.id,
    amount: input.units,
    metadata: { commodity: input.commodity },
  });
  const [updated] = await tx
    .update(players)
    .set({
      credits: player.credits + creditsDelta,
      xp: gain.xp,
      level: gain.level,
      stats,
      standing,
      ...(await spendTurns(tx, player, turnCost ?? TRADE_TURN_COST, now)),
    })
    .where(eq(players.id, player.id))
    .returning();
  // Ledger (#332): the gross leg at the subtotal, tax+fee as their own sink;
  // a sell-side booster rides the sale. The two rows sum to creditsDelta.
  const charges = Math.abs(input.totals.subtotal - input.totals.total);
  await recordCreditFlow(tx, {
    galaxyId: player.galaxyId,
    category: input.side === "buy" ? "trade_buy" : "trade_sell",
    amount: input.side === "buy" ? input.totals.subtotal : creditsDelta + charges,
    now,
  });
  await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "trade_tax", amount: charges, now });

  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "TradeExecuted",
    payload: {
      side: input.side,
      portId: ctx.port.id,
      archetype: ctx.port.archetype,
      commodity: input.commodity,
      units: input.units,
      unitPrice: input.unitPrice,
      ...input.totals,
    },
  });
  return updated!;
}

export interface TradeResult {
  player: PlayerRow;
  cargo: Array<{ commodity: string; units: number; contraband: boolean; avgCost: number }>;
  unitPrice: number;
  totals: TradeTotals;
  stock: { commodity: string; stock: number; maxStock: number };
  /** Sell legs only: avgCost × units sold — what the sold units actually cost to acquire. */
  costBasis?: number;
  /** Sell legs only: totals.total − costBasis. Negative = sold at a loss. */
  profit?: number;
  /** Sell legs only: Credit Booster bonus paid on top of a positive profit (0 when none/loss). */
  boostBonus?: number;
}

export async function executeBuy(
  db: Db,
  input: {
    playerId: string;
    portId: string;
    commodity: string;
    units: number;
    catalog: MarketCatalog;
    shipCatalog: ShipCatalog;
    capture?: CaptureConfig;
    /** Corp alignment spec §5.3 — omit and the levy is exactly v2.0.8's. */
    corpAlignment?: CorpAlignmentConfig;
    xpMultiplier?: number;
    turnCost?: number;
    now?: Date;
  }
): Promise<TradeResult> {
  const now = input.now ?? new Date();
  const { catalog, units } = input;
  // Docking gate + arrest flow (factions §4/§14) — its own tx, BEFORE the trade.
  await assertDockedForMutation(db, { playerId: input.playerId, portId: input.portId, now });
  return db.transaction(async (tx) => {
    const ctx = await loadTradeContext(tx, input, catalog);
    const archetype = archetypeOf(catalog, ctx.port.archetype);

    // Specialist buy-only side (catalog sells:false) — the UI hides Buy for
    // these rows; this guard stays as defense in depth with a friendly message.
    if (!ctx.stockRow.sells) {
      throw new TradeError("NOT_SOLD_HERE", `This port doesn't sell ${input.commodity} — it buys them.`);
    }
    if (ctx.stockRow.stock < units) {
      throw new TradeError("INSUFFICIENT_STOCK", `Insufficient port stock (${ctx.stockRow.stock} available)`);
    }

    // v1 validation order: stock → cargo space → credits. Capacity reads
    // through the one effective-holds path (cargo_compressors included).
    const cargo = await cargoOf(tx, ctx.ship.id);
    const volume = catalog.commodities.find((c) => c.key === input.commodity)!.volumePerUnit;
    const capacity = effectiveHoldsOf(input.shipCatalog.classes.find((c) => c.key === ctx.ship.classKey), ctx.ship);
    // Contraband lots aboard count at their real (mapsTo) volume here.
    const { contraband } = await getSmugglingConfig(tx as never, ctx.player.galaxyId);
    if (cargoVolume(commodityVolumes(catalog, contraband), cargo) + units * volume > capacity) {
      throw new TradeError("INSUFFICIENT_HOLDS", "Not enough cargo space");
    }

    // §4 price bands — ONE domain path: alignment band at faction ports
    // (friendly −20% … hostile +50%) × guild band everywhere (buy-side
    // only, so the market's round-trip-loses invariant holds).
    const factions = await getFactionConfig(tx as never, ctx.player.galaxyId);
    const roles = await getRolesConfig(tx as never, ctx.player.galaxyId);
    const modifiers = priceModifiersFor(ctx.player, ctx.port.archetype, factions, catalog.tuning);
    const taxRate = await effectiveTaxRate(tx, ctx, catalog, input.capture ?? null, roles, input.corpAlignment ?? null);
    // #490: the whole lot prices at its average stock (spec §4) — the
    // same domain call trade.quote shows, and `after` is what we write.
    const { unitPrice, totals, after } = quoteTradeLot({
      row: ctx.stockRow, side: "buy", units, pressureEligible: archetype.pressureEligible,
      modifiers, taxRate, tuning: catalog.tuning,
    });
    if (ctx.player.credits < totals.total) {
      throw new TradeError("INSUFFICIENT_CREDITS", `Costs ${totals.total} credits; you have ${ctx.player.credits}`);
    }

    await tx
      .update(portStock)
      .set({
        stock: after.stock,
        lastTradeAt: now,
        ...(archetype.pressureEligible ? { pressure: after.pressure } : {}),
      })
      .where(and(eq(portStock.portId, ctx.port.id), eq(portStock.commodity, input.commodity)));

    // Weighted-average cost basis: blend the TRUE acquisition cost (subtotal
    // + tax + fee) into the lot. The player row is locked FOR UPDATE above,
    // so reading the existing lot then writing the blend is race-free.
    const existingLot = cargo.find((l) => l.commodity === input.commodity && !l.contraband);
    const newAvgCost = existingLot
      ? blendAvgCost(existingLot.units, existingLot.avgCost, units, totals.total)
      : Math.round(totals.total / units);
    await tx
      .insert(shipCargo)
      .values({ shipId: ctx.ship.id, commodity: input.commodity, units, contraband: false, avgCost: newAvgCost })
      .onConflictDoUpdate({
        target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
        set: { units: sql`${shipCargo.units} + ${units}`, avgCost: newAvgCost },
      });

    await skimToHolder(tx, ctx, input.capture ?? null, totals.tax);
    const player = await finishTrade(
      tx, ctx,
      { side: "buy", commodity: input.commodity, units, unitPrice, totals },
      -totals.total, input.xpMultiplier ?? 1, now, input.turnCost
    );
    // STARNAV price memory (spec §4 L3, leg 5): the price this captain just
    // paid, buy side only — best-effort savepoint, never fails the trade.
    await recordChartPrices(tx, {
      playerId: ctx.player.id,
      galaxyId: ctx.player.galaxyId,
      now,
      source: "trade.buy",
      ports: [{ sectorNumber: ctx.port.sectorNumber, portId: ctx.port.id, commodities: { [input.commodity]: { buy: unitPrice } } }],
    });
    const updatedCargo = await cargoOf(tx, ctx.ship.id);
    return {
      player,
      cargo: updatedCargo.map((l) => ({ commodity: l.commodity, units: l.units, contraband: l.contraband, avgCost: l.avgCost })),
      unitPrice,
      totals,
      stock: { commodity: input.commodity, stock: after.stock, maxStock: ctx.stockRow.maxStock },
    };
  });
}

export async function executeSell(
  db: Db,
  input: {
    playerId: string;
    portId: string;
    commodity: string;
    units: number;
    catalog: MarketCatalog;
    capture?: CaptureConfig;
    /** Corp alignment spec §5.3 — omit and the levy is exactly v2.0.8's. */
    corpAlignment?: CorpAlignmentConfig;
    xpMultiplier?: number;
    turnCost?: number;
    now?: Date;
  }
): Promise<TradeResult> {
  const now = input.now ?? new Date();
  const { catalog, units } = input;
  // Docking gate + arrest flow (factions §4/§14) — its own tx, BEFORE the trade.
  await assertDockedForMutation(db, { playerId: input.playerId, portId: input.portId, now });
  return db.transaction(async (tx) => {
    const ctx = await loadTradeContext(tx, input, catalog);
    const archetype = archetypeOf(catalog, ctx.port.archetype);

    const cargo = await cargoOf(tx, ctx.ship.id);
    const lot = cargo.find((l) => l.commodity === input.commodity && !l.contraband);
    if (!lot || lot.units < units) {
      throw new TradeError("INSUFFICIENT_CARGO", `You hold ${lot?.units ?? 0} units of ${input.commodity}`);
    }

    // §4 sell side: only the hostile penalty applies (a friendly sell bonus
    // paired with the buy discount would print credits — see domain doc).
    const factions = await getFactionConfig(tx as never, ctx.player.galaxyId);
    const roles = await getRolesConfig(tx as never, ctx.player.galaxyId);
    const modifiers = priceModifiersFor(ctx.player, ctx.port.archetype, factions, catalog.tuning);
    const taxRate = await effectiveTaxRate(tx, ctx, catalog, input.capture ?? null, roles, input.corpAlignment ?? null);
    // #490: priced at the lot-average stock (spec §4). Spec §5: sells clamp at
    // maxStock, excess discarded (v1 #1041 rule) — postTradeState applies it.
    const { unitPrice, totals, after } = quoteTradeLot({
      row: ctx.stockRow, side: "sell", units, pressureEligible: archetype.pressureEligible,
      modifiers, taxRate, tuning: catalog.tuning,
    });
    const newStock = after.stock;
    await tx
      .update(portStock)
      .set({
        stock: newStock,
        lastTradeAt: now,
        ...(archetype.pressureEligible ? { pressure: after.pressure } : {}),
      })
      .where(and(eq(portStock.portId, ctx.port.id), eq(portStock.commodity, input.commodity)));

    // Cost basis of exactly the units sold; the surviving lot keeps its
    // avgCost untouched — selling never rewrites what the rest cost.
    const costBasis = lot.avgCost * units;
    const profit = totals.total - costBasis;
    // Credit Booster: +pct of the PROFIT, paid on top — never of gross
    // revenue (a bonus on the sale price would make buy→sell round trips
    // print credits). A loss is never boosted.
    const boostBonus = creditBoostBonus(profit, ctx.player.boosters, now);

    if (lot.units === units) {
      await tx
        .delete(shipCargo)
        .where(and(eq(shipCargo.shipId, ctx.ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)));
    } else {
      await tx
        .update(shipCargo)
        .set({ units: lot.units - units })
        .where(and(eq(shipCargo.shipId, ctx.ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)));
    }

    await skimToHolder(tx, ctx, input.capture ?? null, totals.tax);
    const player = await finishTrade(
      tx, ctx,
      { side: "sell", commodity: input.commodity, units, unitPrice, totals, profit, costBasisKnown: hasCostBasis(lot.avgCost) },
      totals.total + boostBonus, input.xpMultiplier ?? 1, now, input.turnCost
    );
    // STARNAV price memory (leg 5): the price the port just paid, sell side only.
    await recordChartPrices(tx, {
      playerId: ctx.player.id,
      galaxyId: ctx.player.galaxyId,
      now,
      source: "trade.sell",
      ports: [{ sectorNumber: ctx.port.sectorNumber, portId: ctx.port.id, commodities: { [input.commodity]: { sell: unitPrice } } }],
    });
    const updatedCargo = await cargoOf(tx, ctx.ship.id);
    return {
      player,
      cargo: updatedCargo.map((l) => ({ commodity: l.commodity, units: l.units, contraband: l.contraband, avgCost: l.avgCost })),
      unitPrice,
      totals,
      stock: { commodity: input.commodity, stock: newStock, maxStock: ctx.stockRow.maxStock },
      costBasis,
      profit,
      boostBonus,
    };
  });
}

/**
 * A shown sheet / board row → the chart's price memory (leg 5). A row the
 * port does not sell (`sells: false`) remembers `buy: null` — the sheet hides
 * Buy for it — and keeps the sell price the captain can actually get.
 */
export function chartQuotesOf(
  rows: ReadonlyArray<{ commodity: string; sells: boolean; buyPrice: number; sellPrice: number }>
): Record<string, { buy: number | null; sell: number }> {
  return Object.fromEntries(rows.map((r) => [r.commodity, { buy: r.sells ? r.buyPrice : null, sell: r.sellPrice }]));
}

/** Read-only quote sheet: effective prices at current stock + pressure (spec §4). */
export async function getPortInfo(
  db: Db,
  player: PlayerRow,
  portId: string,
  catalog: MarketCatalog,
  /** Region sale-detection floors (smuggling spec §4) — omitted before the module seeds. */
  smuggling?: { regions: Record<string, { saleDetection: number }> }
): Promise<{
  port: { id: string; name: string; archetype: string; sectorNumber: number; taxRate: number; feePct: number; services: string[] };
  commodities: Array<{ commodity: string; sells: boolean; stock: number; maxStock: number; buyPrice: number; sellPrice: number }>;
  saleScanRisk?: { scanPercent: number };
  pricing?: {
    portFaction: "federation" | "pirate" | "neutral";
    alignmentPct: number;
    guildPct: number;
    combinedPct: number;
    sellPct: number;
  };
}> {
  const [port] = await db
    .select()
    .from(ports)
    .where(and(eq(ports.id, portId), eq(ports.galaxyId, player.galaxyId)))
    .limit(1);
  if (!port) throw new TradeError("NO_SUCH_PORT", "No such port");
  if (port.sectorNumber !== player.sectorNumber) {
    throw new TradeError("NOT_AT_PORT", "You must be in the port's sector");
  }
  // Capital docking gate (§4 — query flavor: alignment only, no arrest).
  await assertDockedForQuery(db, player, [port]);
  const archetype = archetypeOf(catalog, port.archetype);
  const factions = await getFactionConfig(db, player.galaxyId);
  const roles = await getRolesConfig(db, player.galaxyId);
  const modifiers = priceModifiersFor(player, port.archetype, factions, catalog.tuning);
  const stockRows = await db.select().from(portStock).where(eq(portStock.portId, port.id));
  // Quote-sheet rate = THE write path's rate for this trader: role perk plus
  // the held-port nudges (member half / outsider levy / §5.3 banner levy).
  // Capture configs are only read for a held port — unheld ports never touch them.
  const [capture, corpAlignment] = port.ownerCorpId
    ? await Promise.all([getCaptureConfig(db, player.galaxyId), getCorpAlignmentConfig(db, player.galaxyId)])
    : [null, null];
  const taxRate = await effectiveTaxRate(db, { player, port }, catalog, capture, roles, corpAlignment);

  let saleScanRisk: { scanPercent: number } | undefined;
  if (smuggling) {
    const [sector] = await db
      .select({ region: sectors.region })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, port.sectorNumber)))
      .limit(1);
    const detection = sector ? smuggling.regions[sector.region]?.saleDetection : undefined;
    if (detection !== undefined) saleScanRisk = { scanPercent: Math.round(detection * 100) };
  }

  const pct = (multiplier: number) => Math.round((multiplier - 1) * 100);
  // Quotes carry the SAME modifiers the trade tx applies — what you see
  // is what you pay (factions spec §4: shown in quotes).
  const commodities = stockRows
    .sort((a, b) => a.commodity.localeCompare(b.commodity))
    .map((row) => {
      const pressure = archetype.pressureEligible ? row.pressure : 0;
      const prices = effectiveUnitPrices(row, pressure, modifiers, catalog.tuning);
      return {
        commodity: row.commodity,
        sells: row.sells,
        stock: row.stock,
        maxStock: row.maxStock,
        buyPrice: prices.buy,
        sellPrice: prices.sell,
      };
    });
  // STARNAV price memory (spec §4 L3, leg 5): this sheet, as shown, into the
  // captain's chart — best-effort, never fails the quote.
  await recordChartPrices(db, {
    playerId: player.id,
    galaxyId: player.galaxyId,
    now: new Date(),
    source: "trade.port",
    ports: [{ sectorNumber: port.sectorNumber, portId: port.id, commodities: chartQuotesOf(commodities) }],
  });
  return {
    ...(saleScanRisk ? { saleScanRisk } : {}),
    port: {
      id: port.id,
      name: port.name,
      archetype: port.archetype,
      sectorNumber: port.sectorNumber,
      // Quote-sheet rate = the trade tx's effectiveTaxRate — what you see is what you pay.
      taxRate,
      // The flat port fee (catalog tuning) — with taxRate, clients can quote
      // real estimated totals instead of guessing at fee tables.
      feePct: catalog.tuning.portFeePct,
      services: archetype.services,
    },
    commodities,
    pricing: {
      portFaction: modifiers.portFaction,
      alignmentPct: pct(modifiers.alignmentBuy),
      guildPct: pct(modifiers.guildBuy),
      combinedPct: pct(modifiers.buy),
      sellPct: pct(modifiers.sell),
    },
  };
}

/**
 * Exact lot quote (#490) — read-only sibling of executeBuy/executeSell. Same
 * gates as the quote sheet (port here, docking query gate), same modifiers
 * and tax rate as the write path, and the SAME domain `quoteTradeLot` call,
 * so the confirm step shows what the trade will charge at the current state.
 * Cargo/credit/holds checks stay with the trade itself.
 */
export async function quoteTrade(
  db: Db,
  player: PlayerRow,
  input: { portId: string; commodity: string; side: TradeSide; units: number },
  catalog: MarketCatalog
): Promise<{ unitPrice: number; totals: TradeTotals; stockAfter: number }> {
  if (!catalog.commodities.some((c) => c.key === input.commodity)) {
    throw new TradeError("UNKNOWN_COMMODITY", `Unknown commodity: ${input.commodity}`);
  }
  const [port] = await db
    .select()
    .from(ports)
    .where(and(eq(ports.id, input.portId), eq(ports.galaxyId, player.galaxyId)))
    .limit(1);
  if (!port) throw new TradeError("NO_SUCH_PORT", "No such port");
  if (port.destroyed) throw new TradeError("PORT_DESTROYED", "This port has been destroyed");
  if (port.sectorNumber !== player.sectorNumber) {
    throw new TradeError("NOT_AT_PORT", "You must be in the port's sector");
  }
  await assertDockedForQuery(db, player, [port]);
  const [stockRow] = await db
    .select()
    .from(portStock)
    .where(and(eq(portStock.portId, port.id), eq(portStock.commodity, input.commodity)))
    .limit(1);
  if (!stockRow) throw new TradeError("UNKNOWN_COMMODITY", "This port does not trade that commodity");
  if (input.side === "buy") {
    if (!stockRow.sells) {
      throw new TradeError("NOT_SOLD_HERE", `This port doesn't sell ${input.commodity} — it buys them.`);
    }
    if (stockRow.stock < input.units) {
      throw new TradeError("INSUFFICIENT_STOCK", `Insufficient port stock (${stockRow.stock} available)`);
    }
  }
  const archetype = archetypeOf(catalog, port.archetype);
  const [factions, roles] = await Promise.all([
    getFactionConfig(db, player.galaxyId),
    getRolesConfig(db, player.galaxyId),
  ]);
  const modifiers = priceModifiersFor(player, port.archetype, factions, catalog.tuning);
  const [capture, corpAlignment] = port.ownerCorpId
    ? await Promise.all([getCaptureConfig(db, player.galaxyId), getCorpAlignmentConfig(db, player.galaxyId)])
    : [null, null];
  const taxRate = await effectiveTaxRate(db, { player, port }, catalog, capture, roles, corpAlignment);
  const { unitPrice, totals, after } = quoteTradeLot({
    row: stockRow, side: input.side, units: input.units, pressureEligible: archetype.pressureEligible,
    modifiers, taxRate, tuning: catalog.tuning,
  });
  // STARNAV price memory (leg 5): the one side this lot quote showed.
  await recordChartPrices(db, {
    playerId: player.id,
    galaxyId: player.galaxyId,
    now: new Date(),
    source: "trade.quote",
    ports: [
      {
        sectorNumber: port.sectorNumber,
        portId: port.id,
        commodities: { [input.commodity]: input.side === "buy" ? { buy: unitPrice } : { sell: unitPrice } },
      },
    ],
  });
  return { unitPrice, totals, stockAfter: after.stock };
}
