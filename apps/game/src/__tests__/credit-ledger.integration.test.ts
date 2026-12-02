/**
 * Faucet/sink ledger (#332) against a real database: the recorder lands the
 * right numbers in the same transaction as the credit write, the ledger
 * reconciles to the wallet exactly, and the console read serves it to a
 * viewer. Coverage of EVERY credit path is the structural test
 * (credit-ledger-coverage.test.ts); this pins the arithmetic.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  creditLedgerDaily,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, creditFlowKind, initialPortStock, type CreditFlowCategory } from "@bbs/domain";
import { recordCreditFlow } from "@bbs/jobs";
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

async function ledgerOf(galaxyId: string): Promise<Map<string, { amount: number; entries: number; kind: string }>> {
  const rows = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, galaxyId));
  return new Map(rows.map((r) => [r.category, { amount: r.amount, entries: r.entries, kind: r.kind }]));
}

async function world() {
  const id = `ledger-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const }]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "agri")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: `Agri ${id.slice(-4)}`, archetype: "agri" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  const uid = `ledger-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ledger ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  return { id, caller, uid, playerId: player.id, port: port! };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ledger-tests");
});

describe("credit_ledger_daily", () => {
  it("records the starter grant at join", async () => {
    const w = await world();
    const [p] = await db.select().from(players).where(eq(players.id, w.playerId));
    expect((await ledgerOf(w.id)).get("starter_grant")).toEqual({ amount: p!.credits + p!.bankCredits, entries: 1, kind: "faucet" });
  });

  it("a port round trip reconciles to the wallet: gross legs + tax/fee sink = the credit delta", async () => {
    const w = await world();
    const buy = await w.caller.trade.buy({ portId: w.port.id, commodity: "organics", units: 20 });
    const sell = await w.caller.trade.sell({ portId: w.port.id, commodity: "organics", units: 20 });
    const ledger = await ledgerOf(w.id);

    expect(ledger.get("trade_buy")).toEqual({ amount: buy.totals.subtotal, entries: 1, kind: "sink" });
    expect(ledger.get("trade_sell")).toEqual({ amount: sell.totals.subtotal, entries: 1, kind: "faucet" });
    const charges = buy.totals.tax + buy.totals.fee + sell.totals.tax + sell.totals.fee;
    expect(ledger.get("trade_tax")).toEqual({ amount: charges, entries: 2, kind: "sink" });

    // Net minted by trading == the wallet's movement, to the credit.
    const net = ledger.get("trade_sell")!.amount - ledger.get("trade_buy")!.amount - ledger.get("trade_tax")!.amount;
    const start = ledger.get("starter_grant")!.amount;
    expect(start + net).toBe(sell.player.credits);
  });

  it("the recorder upserts per (galaxy, day, category), skips non-flows, and the DB pins kind to category", async () => {
    const w = await world();
    const now = new Date("2026-10-01T12:00:00Z");
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 100, now });
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 50, now });
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 0, now }); // not a flow
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: -5, now }); // never negative
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 7, now: new Date("2026-10-02T00:00:01Z") });
    const rows = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, w.id));
    const fines = rows.filter((r) => r.category === "fines").sort((a, b) => a.day.localeCompare(b.day));
    expect(fines.map((r) => [r.day, r.amount, r.entries, r.kind])).toEqual([
      ["2026-10-01", 150, 2, "sink"],
      ["2026-10-02", 7, 1, "sink"],
    ]);
    // A faucet category written as a sink is refused by the CHECK.
    await expect(
      db.insert(creditLedgerDaily).values({ galaxyId: w.id, day: "2026-10-03", category: "trade_sell", kind: "sink", amount: 1, entries: 1 })
    ).rejects.toThrow();
    expect(creditFlowKind("trade_sell" as CreditFlowCategory)).toBe("faucet");
  });

  it("admin.economy.ledger serves the daily fold to a viewer", async () => {
    const w = await world();
    await w.caller.trade.buy({ portId: w.port.id, commodity: "organics", units: 5 });
    const viewerUid = `ledger-viewer-${randomUUID().slice(0, 10)}`;
    const viewer = callerFor(viewerUid);
    await viewer.player.bootstrap({ displayName: `Viewer ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await db.insert(adminUsers).values({ userId: viewerUid, role: "viewer", createdBy: "test" });

    const view = await viewer.admin.economy.ledger({ galaxyId: w.id, days: 14 });
    const ledger = await ledgerOf(w.id);
    const minted = ledger.get("starter_grant")!.amount;
    const destroyed = ledger.get("trade_buy")!.amount + ledger.get("trade_tax")!.amount;
    expect(view.totals).toEqual({ faucets: minted, sinks: destroyed, net: minted - destroyed });
    expect(view.days).toHaveLength(1);
    expect(view.days[0]!.topSink?.category).toBe("trade_buy");
    expect(view.categories.map((c) => c.category)).toEqual(["starter_grant", "trade_buy", "trade_tax"]);

    // Not on the roster → no read.
    await expect(w.caller.admin.economy.ledger({ galaxyId: w.id, days: 14 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
