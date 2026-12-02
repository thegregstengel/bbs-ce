/**
 * Bank bonds + the sink-funded pool — the I/O half (#382). The math is pure
 * domain (`@bbs/domain` bank.ts); this file is where it meets the tables.
 *
 * ACCOUNTING (faucet/sink ledger, #332):
 *  - Pool INFLOW is never a ledger row of its own. It is a slice of a sink
 *    that is ALREADY recorded in full (`recordCreditFlow` feeds the pool in
 *    the same transaction, right after it records the sink). The credits did
 *    leave the players' hands; the pool just parks a slice instead of burning it.
 *  - Bond PRINCIPAL lock/return moves a captain's own bank credits in and out
 *    of a bond: a TRANSFER, ledger-exempt.
 *  - Bond YIELD is a transfer OUT of the pool, and the pool is outside the
 *    player economy (its credits were counted as destroyed when they arrived),
 *    so the yield is recorded as `bond_yield` (faucet-kind, labelled as
 *    pool-funded). That keeps the ledger's net = the true change in
 *    player-held credits, and Σ bond_yield ≤ Σ pool inflow by the pool's
 *    CHECKs — the bank never mints.
 *  - Early-redemption fees are a sink (`bond_early_fee`) that feeds the pool in full.
 *  - The season-end residual burns (`total_burned`) — already counted as sunk.
 *
 * LOCK ORDER: player rows → ledger rows → pool row, the same order every sink
 * site takes (player write, recordCreditFlow → pool feed). The maturity job
 * READS the pool unlocked, pays players, and only then debits the pool with a
 * guarded update — so a trade and a maturity can never deadlock on the pool.
 */
import { and, eq, inArray, lte, sql as dsql, type SQL } from "drizzle-orm";
import { bankBonds, bankPool, outboxEvents, players, type Db } from "@bbs/db";
import { bondAccruedCap, bondYieldCap, settleBonds } from "@bbs/domain";
import { recordCreditFlow } from "./credit-ledger.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Executor = { execute: (query: SQL) => PromiseLike<unknown> };

/** Park `amount` credits in the galaxy's pool (sink slice or early fee). Same tx as the sink. */
export async function feedBankPool(tx: Executor, galaxyId: string, amount: number, now = new Date()): Promise<void> {
  const credits = Math.floor(amount);
  if (!Number.isFinite(credits) || credits <= 0) return;
  await tx.execute(dsql`
    insert into bank_pool (galaxy_id, balance, total_in, updated_at)
    values (${galaxyId}, ${credits}, ${credits}, ${now.toISOString()}::timestamptz)
    on conflict (galaxy_id) do update set
      balance = bank_pool.balance + excluded.balance,
      total_in = bank_pool.total_in + excluded.total_in,
      updated_at = excluded.updated_at
  `);
}

export interface BankPoolState {
  balance: number;
  totalIn: number;
  totalPaid: number;
  totalBurned: number;
}

export async function readBankPool(db: Db | Tx, galaxyId: string): Promise<BankPoolState> {
  const [row] = await db
    .select({ balance: bankPool.balance, totalIn: bankPool.totalIn, totalPaid: bankPool.totalPaid, totalBurned: bankPool.totalBurned })
    .from(bankPool)
    .where(eq(bankPool.galaxyId, galaxyId));
  return row ?? { balance: 0, totalIn: 0, totalPaid: 0, totalBurned: 0 };
}

/** Σ principal of every ACTIVE bond in the galaxy (the pro-rata denominator). */
export async function outstandingBondPrincipal(db: Db | Tx, galaxyId: string): Promise<{ principal: number; count: number }> {
  const [row] = await db
    .select({
      principal: dsql<number>`coalesce(sum(${bankBonds.principal}), 0)::bigint`,
      count: dsql<number>`count(*)::int`,
    })
    .from(bankBonds)
    .where(and(eq(bankBonds.galaxyId, galaxyId), eq(bankBonds.status, "active")));
  return { principal: Number(row?.principal ?? 0), count: Number(row?.count ?? 0) };
}

/** Debit the pool for paid yield. Guarded: a payout the pool cannot cover rolls the whole tx back. */
async function debitPool(tx: Tx, galaxyId: string, amount: number, now: Date): Promise<void> {
  if (amount <= 0) return;
  const rows = await tx
    .update(bankPool)
    .set({
      balance: dsql`${bankPool.balance} - ${amount}`,
      totalPaid: dsql`${bankPool.totalPaid} + ${amount}`,
      updatedAt: now,
    })
    .where(and(eq(bankPool.galaxyId, galaxyId), dsql`${bankPool.balance} >= ${amount}`))
    .returning({ galaxyId: bankPool.galaxyId });
  if (rows.length === 0) throw new Error(`bank pool ${galaxyId} cannot cover ${amount} credits of bond yield`);
}

type SettleStatus = "matured" | "season_settled";

/**
 * Pay a batch of bonds: principal back exactly + the settled yield, straight
 * into each captain's BANK (where the principal came from). One pool read,
 * one pool debit. Returns Σ yield paid.
 */
async function payBonds(
  tx: Tx,
  galaxyId: string,
  bonds: Array<{ id: string; playerId: string; principal: number; entitlement: number }>,
  status: SettleStatus,
  now: Date
): Promise<{ totalYield: number; paid: Array<{ id: string; playerId: string; principal: number; yield: number }> }> {
  if (bonds.length === 0) return { totalYield: 0, paid: [] };
  const pool = await readBankPool(tx, galaxyId);
  const outstanding = await outstandingBondPrincipal(tx, galaxyId);
  const settlement = settleBonds({
    poolBalance: pool.balance,
    totalOutstandingPrincipal: outstanding.principal,
    bonds: bonds.map((b) => ({ id: b.id, principal: b.principal, entitlement: b.entitlement })),
  });
  const byId = new Map(bonds.map((b) => [b.id, b]));
  const paid: Array<{ id: string; playerId: string; principal: number; yield: number }> = [];
  for (const p of settlement.payouts) {
    const bond = byId.get(p.id)!;
    const [settled] = await tx
      .update(bankBonds)
      .set({ status, settledAt: now, principalReturned: bond.principal, yieldPaid: p.yield })
      .where(and(eq(bankBonds.id, bond.id), eq(bankBonds.status, "active")))
      .returning({ id: bankBonds.id });
    if (!settled) continue; // a concurrent redemption won — nothing to pay
    // Principal is a transfer back to the bank; the yield is the pool's
    // payout, recorded below as `bond_yield` (see the file header).
    await tx
      .update(players)
      .set({ bankCredits: dsql`${players.bankCredits} + ${bond.principal + p.yield}` })
      .where(eq(players.id, bond.playerId));
    paid.push({ id: bond.id, playerId: bond.playerId, principal: bond.principal, yield: p.yield });
  }
  const totalYield = paid.reduce((s, p) => s + p.yield, 0);
  await recordCreditFlow(tx, { galaxyId, category: "bond_yield", amount: totalYield, now });
  await debitPool(tx, galaxyId, totalYield, now);
  return { totalYield, paid };
}

/**
 * The 4h tick: every bond whose term has run settles — principal back exactly,
 * yield = min(cap, pro-rata pool share). Idempotent (only `active` rows move).
 */
export async function processBondMaturities(
  db: Db,
  galaxyId: string,
  now = new Date()
): Promise<{ matured: number; yieldPaid: number }> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: bankBonds.id, playerId: bankBonds.playerId, principal: bankBonds.principal, yieldCapBps: bankBonds.yieldCapBps })
      .from(bankBonds)
      .where(and(eq(bankBonds.galaxyId, galaxyId), eq(bankBonds.status, "active"), lte(bankBonds.maturesAt, now)))
      .orderBy(bankBonds.maturesAt);
    if (due.length === 0) return { matured: 0, yieldPaid: 0 };
    const { totalYield, paid } = await payBonds(
      tx,
      galaxyId,
      due.map((b) => ({ id: b.id, playerId: b.playerId, principal: b.principal, entitlement: bondYieldCap(b.principal, b.yieldCapBps) })),
      "matured",
      now
    );
    // One private story per captain per tick (batched, never one per bond).
    const perPlayer = new Map<string, { bonds: number; principal: number; yield: number }>();
    for (const p of paid) {
      const e = perPlayer.get(p.playerId) ?? { bonds: 0, principal: 0, yield: 0 };
      e.bonds++;
      e.principal += p.principal;
      e.yield += p.yield;
      perPlayer.set(p.playerId, e);
    }
    for (const [playerId, e] of perPlayer) {
      await tx.insert(outboxEvents).values({ galaxyId, playerId, eventType: "BondMatured", payload: e });
    }
    return { matured: paid.length, yieldPaid: totalYield };
  });
}

/**
 * Season end (bank spec §5 ②): every outstanding bond settles BEFORE
 * standings — principal back exactly, yield = min(accrued cap, pool share).
 * Then the pool's residual burns. Runs inside endSeason's transaction.
 */
export async function settleBondsForSeasonEnd(
  tx: Tx,
  galaxyId: string,
  now = new Date()
): Promise<{ settled: number; yieldPaid: number; burned: number }> {
  const open = await tx
    .select({
      id: bankBonds.id,
      playerId: bankBonds.playerId,
      principal: bankBonds.principal,
      yieldCapBps: bankBonds.yieldCapBps,
      purchasedAt: bankBonds.purchasedAt,
      maturesAt: bankBonds.maturesAt,
    })
    .from(bankBonds)
    .where(and(eq(bankBonds.galaxyId, galaxyId), eq(bankBonds.status, "active")));
  const { totalYield, paid } = await payBonds(
    tx,
    galaxyId,
    open.map((b) => {
      const termMs = b.maturesAt.getTime() - b.purchasedAt.getTime();
      const elapsedMs = now.getTime() - b.purchasedAt.getTime();
      return { id: b.id, playerId: b.playerId, principal: b.principal, entitlement: bondAccruedCap(b.principal, b.yieldCapBps, elapsedMs, termMs) };
    }),
    "season_settled",
    now
  );
  // §8.4: the residual burns with the season (it was sink money already).
  const residual = (await readBankPool(tx, galaxyId)).balance;
  if (residual > 0) {
    await tx
      .update(bankPool)
      .set({ totalBurned: dsql`${bankPool.totalBurned} + ${residual}`, balance: dsql`${bankPool.balance} - ${residual}`, updatedAt: now })
      .where(eq(bankPool.galaxyId, galaxyId));
  }
  return { settled: paid.length, yieldPaid: totalYield, burned: residual };
}

/**
 * A captain leaving the season (or deleting their account) gets every active
 * bond's principal back to the bank before the rollup — no fee, no yield. The
 * bank is theirs; the yield was not earned.
 */
export async function returnBondsOnLeave(tx: Tx, playerId: string, now = new Date()): Promise<number> {
  const rows = await tx
    .update(bankBonds)
    .set({ status: "redeemed", settledAt: now, principalReturned: dsql`${bankBonds.principal}`, yieldPaid: 0, feePaid: 0 })
    .where(and(eq(bankBonds.playerId, playerId), eq(bankBonds.status, "active")))
    .returning({ principal: bankBonds.principal });
  const principal = rows.reduce((s, r) => s + r.principal, 0);
  if (principal > 0) {
    // ledger-exempt: locked principal back to the captain's own bank (transfer).
    await tx
      .update(players)
      .set({ bankCredits: dsql`${players.bankCredits} + ${principal}` })
      .where(eq(players.id, playerId));
  }
  return principal;
}

/**
 * Console season-state reset: the captain's active bonds are wiped with the
 * rest of their balance (status `forfeited`, nothing returned). Returns the
 * principal so the caller can burn it under `admin_reset` with the balances.
 */
export async function forfeitBondsOnReset(tx: Tx, playerId: string, now = new Date()): Promise<number> {
  const rows = await tx
    .update(bankBonds)
    .set({ status: "forfeited", settledAt: now })
    .where(and(eq(bankBonds.playerId, playerId), eq(bankBonds.status, "active")))
    .returning({ principal: bankBonds.principal });
  return rows.reduce((s, r) => s + r.principal, 0);
}

/** Active-bond principal per player — the reaper and admin reset need it. */
export async function activeBondPrincipalByPlayer(db: Db | Tx, playerIds: string[]): Promise<Map<string, number>> {
  if (playerIds.length === 0) return new Map();
  const rows = await db
    .select({ playerId: bankBonds.playerId, principal: dsql<number>`sum(${bankBonds.principal})::bigint` })
    .from(bankBonds)
    .where(and(inArray(bankBonds.playerId, playerIds), eq(bankBonds.status, "active")))
    .groupBy(bankBonds.playerId);
  return new Map(rows.map((r) => [r.playerId, Number(r.principal)]));
}
