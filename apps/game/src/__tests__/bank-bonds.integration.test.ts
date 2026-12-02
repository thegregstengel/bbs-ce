/**
 * #382 bank bonds over real Postgres: the sink-funded pool (fed inside
 * recordCreditFlow, same tx as the sink), buying/redeeming at the teller,
 * maturity on the tick (principal back exactly + min(cap, pro-rata pool
 * share)), season-end settlement + residual burn, leave returns principal —
 * and the DB CHECKs that make minting a rejected write.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  bankBonds,
  bankPool,
  createDb,
  creditLedgerDaily,
  galaxies,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_BANK_CONFIG, DEFAULT_MARKET_CATALOG, initialPortStock } from "@bbs/domain";
import { endSeason, leaveSeason, processBondMaturities, readBankPool, recordCreditFlow } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const B = DEFAULT_BANK_CONFIG.bonds;
const DAY = 86_400_000;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Sector 0 = stardock (banks), sector 1 = a plain trading port (no teller). */
async function world() {
  const id = `bond-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([0, 1].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  for (const [key, sector] of [["stardock", 0], ["standard", 1]] as const) {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === key)!;
    const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: sector, name: `${key}-${sector}`, archetype: key }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  }
  return { id };
}

async function enroll(galaxyId: string, bankCredits = 1_000_000) {
  const uid = `bond-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Bd ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 10_000, bankCredits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function bank(playerId: string): Promise<number> {
  const [p] = await db.select({ b: players.bankCredits }).from(players).where(eq(players.id, playerId));
  return p!.b;
}

async function ledger(galaxyId: string, category: string): Promise<number> {
  const rows = await db
    .select({ amount: creditLedgerDaily.amount })
    .from(creditLedgerDaily)
    .where(and(eq(creditLedgerDaily.galaxyId, galaxyId), eq(creditLedgerDaily.category, category)));
  return rows.reduce((s, r) => s + r.amount, 0);
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "bond-tests");
  await seedShipCatalog(db, "bond-tests");
});

describe("the pool is fed by existing sinks, in the sink's transaction", () => {
  it("a feeding sink parks its slice; the sink row stays the full amount; faucets and other sinks feed nothing", async () => {
    const w = await world();
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 1_000 });
    await recordCreditFlow(db, { galaxyId: w.id, category: "trade_tax", amount: 555 });
    await recordCreditFlow(db, { galaxyId: w.id, category: "ship_purchase", amount: 1_000_000 });
    await recordCreditFlow(db, { galaxyId: w.id, category: "trade_sell", amount: 1_000_000 });
    expect(await ledger(w.id, "fines")).toBe(1_000);
    const pool = await readBankPool(db, w.id);
    expect(pool).toEqual({ balance: 100 + 55, totalIn: 155, totalPaid: 0, totalBurned: 0 });
  });

  it("a rolled-back sink leaves no pool inflow (same transaction)", async () => {
    const w = await world();
    await expect(
      db.transaction(async (tx) => {
        await recordCreditFlow(tx, { galaxyId: w.id, category: "provisions", amount: 10_000 });
        throw new Error("roll back");
      })
    ).rejects.toThrow("roll back");
    expect((await readBankPool(db, w.id)).balance).toBe(0);
  });

  it("a real sink path feeds it: buying provisions at the dock", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await db.update(players).set({ credits: 500_000, turns: 0 }).where(eq(players.id, a.playerId));
    const r = await a.caller.portServices.buyProvisions({ turns: 5 });
    expect(r.cost).toBeGreaterThan(0);
    expect(await ledger(w.id, "provisions")).toBe(r.cost);
    expect((await readBankPool(db, w.id)).totalIn).toBe(Math.floor((r.cost * 1_000) / 10_000));
  });
});

describe("buying and listing bonds", () => {
  it("locks bank credits (a transfer — no ledger row), shows a projected range, and refuses what it must", async () => {
    const w = await world();
    const a = await enroll(w.id, 300_000);
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 10_000 }); // pool 1,000

    const quote = await a.caller.bank.bondQuote({ amount: 100_000 });
    expect(quote.block).toBeNull();
    expect(quote.projected).toEqual({ low: 1_000, high: 2_000 }); // alone in the pool → whole pool, capped at 2%

    const bought = await a.caller.bank.buyBond({ amount: 100_000 });
    expect(bought.bankBalance).toBe(200_000);
    expect(bought.player.bankCredits).toBe(200_000);

    await expect(a.caller.bank.buyBond({ amount: B.minPrincipal - 1 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(a.caller.bank.buyBond({ amount: 250_000 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/bank balance/),
    });
    expect(await bank(a.playerId)).toBe(200_000); // refused buys rolled back
    expect((await a.caller.bank.bondQuote({ amount: 250_000 })).block).toBe("INSUFFICIENT_BANK");

    const view = await a.caller.bank.bonds();
    expect(view.active).toEqual({ count: 1, principal: 100_000 });
    expect(view.pool.balance).toBe(1_000);
    expect(view.bonds[0]).toMatchObject({ status: "active", principal: 100_000, projected: { low: 1_000, high: 2_000 } });
    expect(view.bonds[0]!.earlyReturn).toEqual({ fee: 1_000, returned: 99_000 });
    expect(await ledger(w.id, "bond_yield")).toBe(0);
  });

  it("needs a teller to buy — a plain trading port refuses", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await expect(a.caller.bank.buyBond({ amount: 50_000 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Reading is allowed anywhere.
    expect((await a.caller.bank.bonds()).bonds).toEqual([]);
  });

  it("caps active bonds per captain", async () => {
    const w = await world();
    const a = await enroll(w.id, 10_000_000);
    for (let i = 0; i < B.maxActivePerPlayer; i++) await a.caller.bank.buyBond({ amount: B.minPrincipal });
    await expect(a.caller.bank.buyBond({ amount: B.minPrincipal })).rejects.toMatchObject({ message: expect.stringMatching(/already hold/) });
  });
});

describe("maturity on the tick", () => {
  it("returns principal EXACTLY + yield capped at the cap; the pool pays it; the ledger shows bond_yield", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 1_000_000 }); // pool 100,000 — fat
    await a.caller.bank.buyBond({ amount: 200_000 });
    const before = await bank(a.playerId);

    // Not yet due.
    expect(await processBondMaturities(db, w.id, new Date(Date.now() + DAY))).toEqual({ matured: 0, yieldPaid: 0 });

    const r = await processBondMaturities(db, w.id, new Date(Date.now() + 8 * DAY));
    expect(r).toEqual({ matured: 1, yieldPaid: 4_000 }); // 2% cap
    expect(await bank(a.playerId)).toBe(before + 200_000 + 4_000);
    const [bond] = await db.select().from(bankBonds).where(eq(bankBonds.playerId, a.playerId));
    expect(bond).toMatchObject({ status: "matured", principalReturned: 200_000, yieldPaid: 4_000, feePaid: 0 });
    expect(await readBankPool(db, w.id)).toEqual({ balance: 96_000, totalIn: 100_000, totalPaid: 4_000, totalBurned: 0 });
    expect(await ledger(w.id, "bond_yield")).toBe(4_000);
    const events = await db.select().from(outboxEvents).where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "BondMatured")));
    expect(events).toHaveLength(1);
    expect(events[0]!.playerId).toBe(a.playerId);
    expect(events[0]!.payload).toMatchObject({ bonds: 1, principal: 200_000, yield: 4_000 });

    // Idempotent: a second run pays nothing.
    expect(await processBondMaturities(db, w.id, new Date(Date.now() + 9 * DAY))).toEqual({ matured: 0, yieldPaid: 0 });
  });

  it("a thin pool pays pro-rata across ALL outstanding principal — never more than it holds, never negative", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 10_000 }); // pool 1,000
    await a.caller.bank.buyBond({ amount: 300_000 });
    await b.caller.bank.buyBond({ amount: 100_000 });
    // Only a's bond is due: it takes 3/4 of the pool, b's quarter stays put.
    await db
      .update(bankBonds)
      .set({ maturesAt: new Date(Date.now() + 2 * DAY) })
      .where(eq(bankBonds.playerId, b.playerId));
    await db
      .update(bankBonds)
      .set({ maturesAt: sql`${bankBonds.purchasedAt} + interval '1 hour'` })
      .where(eq(bankBonds.playerId, a.playerId));
    const r1 = await processBondMaturities(db, w.id, new Date(Date.now() + DAY));
    expect(r1).toEqual({ matured: 1, yieldPaid: 750 });
    expect((await readBankPool(db, w.id)).balance).toBe(250);
    const r2 = await processBondMaturities(db, w.id, new Date(Date.now() + 3 * DAY));
    expect(r2).toEqual({ matured: 1, yieldPaid: 250 });
    expect(await readBankPool(db, w.id)).toEqual({ balance: 0, totalIn: 1_000, totalPaid: 1_000, totalBurned: 0 });
    // An empty pool still returns principal exactly, with zero yield.
    const c = await enroll(w.id);
    await c.caller.bank.buyBond({ amount: 50_000 });
    const before = await bank(c.playerId);
    expect(await processBondMaturities(db, w.id, new Date(Date.now() + 8 * DAY))).toEqual({ matured: 1, yieldPaid: 0 });
    expect(await bank(c.playerId)).toBe(before + 50_000);
  });
});

describe("early redemption", () => {
  it("returns principal − fee, forfeits yield, and parks the fee in the pool (a recorded sink)", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const { bondId } = await a.caller.bank.buyBond({ amount: 100_000 });
    const before = await bank(a.playerId);
    const r = await a.caller.bank.redeemBond({ bondId });
    expect(r).toMatchObject({ returned: 99_000, fee: 1_000 });
    expect(await bank(a.playerId)).toBe(before + 99_000);
    expect(await ledger(w.id, "bond_early_fee")).toBe(1_000);
    expect(await readBankPool(db, w.id)).toEqual({ balance: 1_000, totalIn: 1_000, totalPaid: 0, totalBurned: 0 });
    await expect(a.caller.bank.redeemBond({ bondId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Someone else's bond is not yours to redeem.
    const b = await enroll(w.id);
    const theirs = await b.caller.bank.buyBond({ amount: 20_000 });
    await expect(a.caller.bank.redeemBond({ bondId: theirs.bondId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("season lifecycle", () => {
  it("leaving returns locked principal (no yield, no fee) before the rollup", async () => {
    const w = await world();
    const a = await enroll(w.id, 500_000);
    await a.caller.bank.buyBond({ amount: 200_000 });
    await leaveSeason(db, { playerId: a.playerId });
    expect(await bank(a.playerId)).toBe(500_000);
    const [bond] = await db.select().from(bankBonds).where(eq(bankBonds.playerId, a.playerId));
    expect(bond).toMatchObject({ status: "redeemed", principalReturned: 200_000, feePaid: 0, yieldPaid: 0 });
  });

  it("season end settles every bond BEFORE standings (principal + accrued, pool-capped yield) and burns the residual", async () => {
    const w = await world();
    const a = await enroll(w.id, 500_000);
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 1_000_000 }); // pool 100,000
    await a.caller.bank.buyBond({ amount: 400_000 });
    // Half-way through the term: accrued cap = 1% of 400k = 4,000.
    const now = new Date(Date.now() + (B.termHours * 3_600_000) / 2);
    const { standings } = await endSeason(db, { adminUserId: "test", seasonId: w.id, now });
    const [bond] = await db.select().from(bankBonds).where(eq(bankBonds.playerId, a.playerId));
    expect(bond!.status).toBe("season_settled");
    expect(bond!.principalReturned).toBe(400_000);
    expect(bond!.yieldPaid).toBeGreaterThanOrEqual(3_990);
    expect(bond!.yieldPaid).toBeLessThanOrEqual(4_000);
    expect(standings.find((s) => s.playerId === a.playerId)!.credits).toBe(10_000 + 500_000 + bond!.yieldPaid);
    const pool = await readBankPool(db, w.id);
    expect(pool.balance).toBe(0);
    expect(pool.totalBurned).toBe(100_000 - bond!.yieldPaid);
  });
});

describe("the DB refuses minting (CHECKs)", () => {
  it("a pool debit past zero, an untraceable balance, a short principal or an over-cap yield are rejected writes", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await recordCreditFlow(db, { galaxyId: w.id, category: "fines", amount: 1_000 });
    await expect(db.update(bankPool).set({ balance: -1, totalPaid: 101 }).where(eq(bankPool.galaxyId, w.id))).rejects.toThrow();
    await expect(db.update(bankPool).set({ balance: 5_000 }).where(eq(bankPool.galaxyId, w.id))).rejects.toThrow();
    const { bondId } = await a.caller.bank.buyBond({ amount: 100_000 });
    const settle = (set: Partial<typeof bankBonds.$inferInsert>) =>
      db.update(bankBonds).set({ settledAt: new Date(), ...set }).where(eq(bankBonds.id, bondId));
    await expect(settle({ status: "matured", principalReturned: 99_999 })).rejects.toThrow();
    await expect(settle({ status: "matured", principalReturned: 100_000, yieldPaid: 2_001 })).rejects.toThrow();
    await expect(settle({ status: "redeemed", principalReturned: 100_000, feePaid: 1 })).rejects.toThrow();
    await expect(settle({ status: "matured", principalReturned: 100_000, yieldPaid: 2_000 })).resolves.toBeDefined();
  });
});
