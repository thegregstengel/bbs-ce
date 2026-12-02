/**
 * Trade module integration tests — market spec v1.0 golden values over real
 * Postgres. Ports are built from the launch catalog via initialPortStock
 * (the same one-copy path S1.4's generator will use).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, initialPortStock } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function buildPort(galaxyId: string, sectorNumber: number, archetypeKey: string) {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber, name: `${archetype.name} ${galaxyId.slice(-4)}`, archetype: archetypeKey })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

/** Galaxy with agri + standard + blackmarket ports at sector 0, standard port at sector 1. */
async function tradeWorld() {
  const id = `trade-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const [agri, standard, blackmarket, remote] = await Promise.all([
    buildPort(id, 0, "agri"),
    buildPort(id, 0, "standard"),
    buildPort(id, 0, "blackmarket"),
    buildPort(id, 1, "standard"),
  ]);

  const uid = `trade-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Trader ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  return { id, caller, playerId: player.id, agri: agri!, standard: standard!, blackmarket: blackmarket!, remote: remote! };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "trade-tests");
});

describe("trade.port (quote sheet)", () => {
  it("prices the fresh agri port at spec §4 values and flags strict specialization", async () => {
    const w = await tradeWorld();
    const info = await w.caller.trade.port({ portId: w.agri.id });

    expect(info.port).toMatchObject({ archetype: "agri", taxRate: 0.04, sectorNumber: 0 });
    const byKey = Object.fromEntries(info.commodities.map((c) => [c.commodity, c]));
    expect(byKey.organics).toMatchObject({ sells: true, stock: 30_000, maxStock: 60_000, buyPrice: 75, sellPrice: 67 });
    expect(byKey.fuel).toMatchObject({ sells: false }); // strict — never purchasable here
    expect(byKey.fuel!.stock).toBe(2_000); // 0.25×max buy-only buffer
    // Buy-only rows still quote the SELL side — what the port pays — so the
    // client can render "Not sold here — port pays ~X cr" (per-commodity modes).
    expect(byKey.fuel!.sellPrice).toBeGreaterThan(0);
    expect(byKey.equipment).toMatchObject({ sells: false });
    expect(byKey.equipment!.sellPrice).toBeGreaterThan(0);
  });

  it("requires presence in the port's sector", async () => {
    const w = await tradeWorld();
    await expect(w.caller.trade.port({ portId: w.remote.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("trade.buy", () => {
  it("buys at anchor price with tax+fee, fills cargo, spends a turn, awards XP", async () => {
    const w = await tradeWorld();
    // 20 units of organics fills the 20-hold starter exactly (volume 1).
    const result = await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 20 });

    // 20 × 75 = 1500; tax 4% = 60; fee 1% = 15 → 1575.
    expect(result.totals).toEqual({ unitPrice: 75, subtotal: 1500, tax: 60, fee: 15, total: 1575 });
    expect(result.player.credits).toBe(5000 - 1575);
    expect(result.player.turns).toBe(249);
    expect(result.player.xp).toBe(3); // floor(1500/500)
    // avgCost = round(1575 / 20) — cost basis includes tax + fee.
    expect(result.cargo).toEqual([{ commodity: "organics", units: 20, contraband: false, avgCost: 79 }]);
    expect(result.stock).toMatchObject({ stock: 29_980 });
  });

  it("enforces holds with per-commodity volume (equipment ×2)", async () => {
    const w = await tradeWorld();
    await expect(
      w.caller.trade.buy({ portId: w.standard.id, commodity: "equipment", units: 11 }) // 22 volume > 20 holds
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("cargo space") });
    // 10 units = 20 volume fits, but 10 × 550 × 1.03 = 5665 > 5000 credits.
    await expect(
      w.caller.trade.buy({ portId: w.standard.id, commodity: "equipment", units: 10 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("credits") });
  });

  it("blocks buy-only commodities (strict specialization) and depleted stock", async () => {
    const w = await tradeWorld();
    // Friendly + specific: names the commodity and points at the port's real mode.
    await expect(w.caller.trade.buy({ portId: w.agri.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "This port doesn't sell fuel — it buys them.",
    });

    await db
      .update(portStock)
      .set({ stock: 5 })
      .where(and(eq(portStock.portId, w.standard.id), eq(portStock.commodity, "fuel")));
    await expect(w.caller.trade.buy({ portId: w.standard.id, commodity: "fuel", units: 10 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Insufficient port stock"),
    });
  });

  it("accumulates pressure per unit on every ordinary port (underworld too, #344), and stamps lastTradeAt", async () => {
    const w = await tradeWorld();
    await w.caller.trade.buy({ portId: w.standard.id, commodity: "organics", units: 15 });
    const [standardRow] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.standard.id), eq(portStock.commodity, "organics")));
    expect(standardRow?.pressure).toBe(15);
    expect(standardRow?.lastTradeAt).toBeInstanceOf(Date);

    const w2 = await tradeWorld();
    await w2.caller.trade.buy({ portId: w2.blackmarket.id, commodity: "fuel", units: 10 });
    const [bmRow] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w2.blackmarket.id), eq(portStock.commodity, "fuel")));
    // #344: the black market saturates like any other port now — the
    // blackmarket→federation equipment route was the unpressured printer.
    // Only the three capitals stay exempt (domain market-catalog defaults).
    expect(bmRow?.pressure).toBe(10);
    expect(bmRow?.lastTradeAt).toBeInstanceOf(Date);
  });

  it("blends a weighted-average cost basis across buys at different prices", async () => {
    const w = await tradeWorld();
    // Leg 1 — agri organics @ 75: 750 + 30 tax (4%) + 7 fee → 787; avg 79.
    const first = await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 10 });
    expect(first.totals.total).toBe(787);
    expect(first.cargo).toEqual([{ commodity: "organics", units: 10, contraband: false, avgCost: 79 }]);

    // Leg 2 — standard organics near anchor 135 (leg 1's guild-standing tick
    // shaves the quote, so derive the blend from the actual totals):
    // newAvg = round((10×79 + leg2 total) / 20).
    const second = await w.caller.trade.buy({ portId: w.standard.id, commodity: "organics", units: 10 });
    expect(second.totals.unitPrice).toBeGreaterThan(first.totals.unitPrice); // genuinely different prices
    const expectedAvg = Math.round((10 * 79 + second.totals.total) / 20);
    expect(second.cargo).toEqual([{ commodity: "organics", units: 20, contraband: false, avgCost: expectedAvg }]);
  });

  it("charges zero tax at the blackmarket (fee still applies)", async () => {
    const w = await tradeWorld();
    const result = await w.caller.trade.buy({ portId: w.blackmarket.id, commodity: "fuel", units: 10 });
    expect(result.totals).toEqual({ unitPrice: 80, subtotal: 800, tax: 0, fee: 8, total: 808 });
  });
});

describe("trade.sell", () => {
  it("sells back at the swung sell price; single-port round trips always lose (spec §10.1)", async () => {
    const w = await tradeWorld();
    const buy = await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 20 });
    const sell = await w.caller.trade.sell({ portId: w.agri.id, commodity: "organics", units: 20 });

    // Stock ~baseline → sell price 67. 20 × 67 = 1340; tax 53; fee 13 → 1274.
    expect(sell.totals).toEqual({ unitPrice: 67, subtotal: 1340, tax: 53, fee: 13, total: 1274 });
    expect(sell.totals.total).toBeLessThan(buy.totals.total);
    expect(sell.player.credits).toBe(5000 - 1575 + 1274);
    expect(sell.cargo).toEqual([]); // lot fully consumed
    expect(sell.player.turns).toBe(248);
    // Real cost-basis accounting: basis 20 × 79 = 1580 → a 306-credit LOSS.
    expect(sell.costBasis).toBe(1580);
    expect(sell.profit).toBe(1274 - 1580);
    expect(sell.profit).toBeLessThan(0);
  });

  it("pays real profit = proceeds − cost basis on a cross-port run; partial sells keep avgCost", async () => {
    const w = await tradeWorld();
    // Buy 10 organics at agri for 787 (avg 79); sell 6 at the standard port.
    await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 10 });
    const sell = await w.caller.trade.sell({ portId: w.standard.id, commodity: "organics", units: 6 });

    expect(sell.costBasis).toBe(6 * 79);
    expect(sell.profit).toBe(sell.totals.total - 6 * 79);
    expect(sell.profit).toBeGreaterThan(0); // the arbitrage loop is profitable
    // Survivors keep their basis — selling never rewrites avgCost.
    expect(sell.cargo).toEqual([{ commodity: "organics", units: 4, contraband: false, avgCost: 79 }]);
    // Buys never carry the sell-only accounting fields.
    const buy = await w.caller.trade.buy({ portId: w.standard.id, commodity: "fuel", units: 1 });
    expect(buy.costBasis).toBeUndefined();
    expect(buy.profit).toBeUndefined();
  });

  it("rejects overselling cargo and selling what you do not hold", async () => {
    const w = await tradeWorld();
    await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 5 });
    await expect(w.caller.trade.sell({ portId: w.agri.id, commodity: "organics", units: 6 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("You hold 5"),
    });
    await expect(w.caller.trade.sell({ portId: w.agri.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  it("clamps port stock at maxStock — excess is discarded but the player is paid (v1 #1041)", async () => {
    const w = await tradeWorld();
    await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 10 });
    // Fill the standard port's organics to the brim, then sell into it.
    await db
      .update(portStock)
      .set({ stock: 15_000 }) // standard organics maxStock
      .where(and(eq(portStock.portId, w.standard.id), eq(portStock.commodity, "organics")));

    const sell = await w.caller.trade.sell({ portId: w.standard.id, commodity: "organics", units: 10 });
    expect(sell.stock).toMatchObject({ stock: 15_000, maxStock: 15_000 }); // clamped
    expect(sell.totals.total).toBeGreaterThan(0); // still paid (at the flooded floor price)
  });
});

describe("#490 lots price at their average stock — same-port flipping loses at any size", () => {
  /** A guild-saturated captain with a big hold and deep pockets (the prod loop's shape). */
  async function bigTrader() {
    const w = await tradeWorld();
    await db
      .update(players)
      .set({ credits: 5_000_000, standing: { guild: 1_000 } })
      .where(eq(players.id, w.playerId));
    await db.update(ships).set({ holds: 3_000 }).where(eq(ships.playerId, w.playerId));
    return w;
  }
  const credits = async (playerId: string) =>
    (await db.select({ c: players.credits }).from(players).where(eq(players.id, playerId)))[0]!.c;

  it("buy→sell of a full 2,500 lot at the blackmarket strictly loses; trade.quote = what each leg charges", async () => {
    const w = await bigTrader();
    const start = await credits(w.playerId);
    const lot = { portId: w.blackmarket.id, commodity: "organics", units: 2_500 };

    const sheet = await w.caller.trade.port({ portId: w.blackmarket.id });
    const sheetBuy = sheet.commodities.find((c) => c.commodity === "organics")!.buyPrice;
    const buyQuote = await w.caller.trade.quote({ ...lot, side: "buy" });
    const buy = await w.caller.trade.buy(lot);
    expect(buy.totals).toEqual({
      unitPrice: buyQuote.unitPrice,
      subtotal: buyQuote.subtotal,
      tax: buyQuote.tax,
      fee: buyQuote.fee,
      total: buyQuote.total,
    });
    expect(buy.stock.stock).toBe(buyQuote.stockAfter);
    // The per-unit sheet quotes the current state; the lot pays its average (scarcer) one.
    expect(buy.totals.unitPrice).toBeGreaterThan(sheetBuy);

    const sellQuote = await w.caller.trade.quote({ ...lot, side: "sell" });
    const sell = await w.caller.trade.sell(lot);
    expect(sell.totals.total).toBe(sellQuote.total);
    expect(sell.totals.unitPrice).toBe(sellQuote.unitPrice);
    expect(sell.totals.unitPrice).toBeLessThan(buy.totals.unitPrice);
    expect(await credits(w.playerId)).toBeLessThan(start);
  });

  it("sell→buy of a 2,500 lot strictly loses too", async () => {
    const w = await bigTrader();
    const shipId = (await db.select({ id: ships.id }).from(ships).where(eq(ships.playerId, w.playerId)))[0]!.id;
    await db.insert(shipCargo).values({ shipId, commodity: "organics", units: 2_500, contraband: false, avgCost: 90 });
    const start = await credits(w.playerId);
    const lot = { portId: w.blackmarket.id, commodity: "organics", units: 2_500 };
    await w.caller.trade.sell(lot);
    await w.caller.trade.buy(lot);
    expect(await credits(w.playerId)).toBeLessThan(start);
  });

  it("trade.quote rejects what the trade would reject (buy-only rows, short stock)", async () => {
    const w = await tradeWorld();
    await expect(w.caller.trade.quote({ portId: w.agri.id, commodity: "fuel", units: 1, side: "buy" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(
      w.caller.trade.quote({ portId: w.agri.id, commodity: "organics", units: 1_000_000, side: "buy" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("Insufficient port stock") });
    await expect(w.caller.trade.quote({ portId: w.remote.id, commodity: "organics", units: 1, side: "sell" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });
});
