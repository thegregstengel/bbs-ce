/**
 * Bank bonds — the player-facing half (#382). Buy, list, redeem early; the
 * maturity payout and season-end settlement live in @bbs/jobs (bank.ts),
 * and the math in @bbs/domain (bank.ts). Accounting is explained in the
 * @bbs/jobs file header: principal = transfer, yield = pool payout recorded
 * as `bond_yield`, early fee = `bond_early_fee` sink fed to the pool in full.
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { bankBonds, players, type Db } from "@bbs/db";
import {
  bondPurchaseBlock,
  earlyRedemption,
  projectBondYield,
  type BankConfig,
  type BondPurchaseBlock,
  type BondProjection,
} from "@bbs/domain";
import { feedBankPool, outstandingBondPrincipal, readBankPool, recordCreditFlow, type BankPoolState } from "@bbs/jobs";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type PlayerRow = typeof players.$inferSelect;

export class BondError extends Error {
  constructor(
    public readonly code: BondPurchaseBlock | "NO_SUCH_BOND",
    message: string
  ) {
    super(message);
  }
}

const BLOCK_MESSAGES: Record<BondPurchaseBlock, (c: BankConfig, principal: number) => string> = {
  DISABLED: () => "The bank isn't selling bonds right now",
  TOO_SMALL: (c) => `The smallest bond is ${c.bonds.minPrincipal.toLocaleString()} cr`,
  TOO_MANY: (c) => `You already hold ${c.bonds.maxActivePerPlayer} bonds — the most the bank will carry for one captain`,
  OVER_LIMIT: (c) => `The bank caps one captain's bonds at ${c.bonds.maxPrincipalPerPlayer.toLocaleString()} cr in total`,
  INSUFFICIENT_BANK: (_c, principal) => `Bonds are bought from your bank balance — you need ${principal.toLocaleString()} cr on deposit`,
};

export interface BondRow {
  id: string;
  principal: number;
  yieldCapBps: number;
  status: string;
  purchasedAt: string;
  maturesAt: string;
  settledAt: string | null;
  yieldPaid: number;
  principalReturned: number;
  feePaid: number;
  /** Active bonds only: today's projected yield range. Settled bonds: null. */
  projected: BondProjection | null;
  /** Active bonds only: what an early redemption would return right now. */
  earlyReturn: { fee: number; returned: number } | null;
}

export interface BondsView {
  enabled: boolean;
  termHours: number;
  yieldCapBps: number;
  minPrincipal: number;
  maxPrincipalPerPlayer: number;
  maxActivePerPlayer: number;
  earlyRedemptionFeeBps: number;
  pool: { balance: number; outstandingPrincipal: number; outstandingBonds: number };
  active: { count: number; principal: number };
  bonds: BondRow[];
}

async function playerActive(db: Db | Tx, playerId: string): Promise<{ count: number; principal: number }> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int`, principal: sql<number>`coalesce(sum(${bankBonds.principal}), 0)::bigint` })
    .from(bankBonds)
    .where(and(eq(bankBonds.playerId, playerId), eq(bankBonds.status, "active")));
  return { count: Number(row?.count ?? 0), principal: Number(row?.principal ?? 0) };
}

/** The Bonds card: terms, pool, the captain's active + recent bonds with projections. */
export async function listBonds(db: Db, input: { player: PlayerRow; config: BankConfig; limit?: number }): Promise<BondsView> {
  const { player, config } = input;
  const [pool, outstanding, mine, rows] = await Promise.all([
    readBankPool(db, player.galaxyId),
    outstandingBondPrincipal(db, player.galaxyId),
    playerActive(db, player.id),
    db
      .select()
      .from(bankBonds)
      .where(eq(bankBonds.playerId, player.id))
      .orderBy(desc(bankBonds.purchasedAt))
      .limit(input.limit ?? 25),
  ]);
  return {
    ...config.bonds,
    pool: { balance: pool.balance, outstandingPrincipal: outstanding.principal, outstandingBonds: outstanding.count },
    active: mine,
    bonds: rows.map((b) => {
      const active = b.status === "active";
      return {
        id: b.id,
        principal: b.principal,
        yieldCapBps: b.yieldCapBps,
        status: b.status,
        purchasedAt: b.purchasedAt.toISOString(),
        maturesAt: b.maturesAt.toISOString(),
        settledAt: b.settledAt ? b.settledAt.toISOString() : null,
        yieldPaid: b.yieldPaid,
        principalReturned: b.principalReturned,
        feePaid: b.feePaid,
        projected: active
          ? projectBondYield({
              principal: b.principal,
              yieldCapBps: b.yieldCapBps,
              poolBalance: pool.balance,
              totalOutstandingPrincipal: outstanding.principal,
            })
          : null,
        earlyReturn: active ? earlyRedemption(b.principal, config.bonds.earlyRedemptionFeeBps) : null,
      };
    }),
  };
}

export interface BondQuote {
  principal: number;
  termHours: number;
  yieldCapBps: number;
  projected: BondProjection;
  maturesAt: string;
  block: BondPurchaseBlock | null;
  blockReason: string | null;
}

/** "What would a bond of N credits earn?" — the projected range, and why not if it can't be bought. */
export async function quoteBond(
  db: Db,
  input: { player: PlayerRow; config: BankConfig; principal: number; now?: Date }
): Promise<BondQuote> {
  const { player, config, principal } = input;
  const now = input.now ?? new Date();
  const [pool, outstanding, mine] = await Promise.all([
    readBankPool(db, player.galaxyId),
    outstandingBondPrincipal(db, player.galaxyId),
    playerActive(db, player.id),
  ]);
  const block = bondPurchaseBlock(config.bonds, {
    principal,
    bankCredits: player.bankCredits,
    activeCount: mine.count,
    activePrincipal: mine.principal,
  });
  return {
    principal,
    termHours: config.bonds.termHours,
    yieldCapBps: config.bonds.yieldCapBps,
    projected: projectBondYield({
      principal: Math.max(0, principal),
      yieldCapBps: config.bonds.yieldCapBps,
      poolBalance: pool.balance,
      totalOutstandingPrincipal: outstanding.principal + Math.max(0, principal),
    }),
    maturesAt: new Date(now.getTime() + config.bonds.termHours * 3_600_000).toISOString(),
    block,
    blockReason: block ? BLOCK_MESSAGES[block](config, principal) : null,
  };
}

/**
 * Lock `principal` bank credits in a bond. Guarded: the bank debit carries
 * the balance check, and the per-captain caps are re-checked AFTER the debit
 * locked the player row, so two concurrent buys can't both slip under a cap.
 */
export async function buyBond(
  db: Db,
  input: { player: PlayerRow; config: BankConfig; principal: number; now?: Date }
): Promise<{ player: PlayerRow; bondId: string; maturesAt: string; projected: BondProjection }> {
  const { config, principal } = input;
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    // ledger-exempt: bank -> bond principal (transfer; returned exactly at maturity).
    const [updated] = await tx
      .update(players)
      .set({ bankCredits: sql`${players.bankCredits} - ${principal}` })
      .where(and(eq(players.id, input.player.id), gte(players.bankCredits, principal)))
      .returning();
    const mine = await playerActive(tx, input.player.id);
    // Judged on the pre-debit balance; a refused debit means the bank was short.
    const block =
      bondPurchaseBlock(config.bonds, {
        principal,
        bankCredits: updated ? updated.bankCredits + principal : Math.min(input.player.bankCredits, principal - 1),
        activeCount: mine.count,
        activePrincipal: mine.principal,
      }) ?? (updated ? null : "INSUFFICIENT_BANK");
    if (block || !updated) {
      const code = block ?? "INSUFFICIENT_BANK";
      throw new BondError(code, BLOCK_MESSAGES[code](config, principal));
    }
    const maturesAt = new Date(now.getTime() + config.bonds.termHours * 3_600_000);
    const [bond] = await tx
      .insert(bankBonds)
      .values({
        galaxyId: updated.galaxyId,
        playerId: updated.id,
        principal,
        yieldCapBps: config.bonds.yieldCapBps,
        purchasedAt: now,
        maturesAt,
      })
      .returning({ id: bankBonds.id });
    const [pool, outstanding] = await Promise.all([readBankPool(tx, updated.galaxyId), outstandingBondPrincipal(tx, updated.galaxyId)]);
    return {
      player: updated,
      bondId: bond!.id,
      maturesAt: maturesAt.toISOString(),
      projected: projectBondYield({
        principal,
        yieldCapBps: config.bonds.yieldCapBps,
        poolBalance: pool.balance,
        totalOutstandingPrincipal: outstanding.principal,
      }),
    };
  });
}

/** Cash a bond in before maturity: principal − fee back to the bank, yield forfeited, fee into the pool. */
export async function redeemBondEarly(
  db: Db,
  input: { player: PlayerRow; config: BankConfig; bondId: string; now?: Date }
): Promise<{ player: PlayerRow; returned: number; fee: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [bond] = await tx
      .select()
      .from(bankBonds)
      .where(and(eq(bankBonds.id, input.bondId), eq(bankBonds.playerId, input.player.id), eq(bankBonds.status, "active")))
      .for("update");
    if (!bond) throw new BondError("NO_SUCH_BOND", "No active bond by that id");
    const { fee, returned } = earlyRedemption(bond.principal, input.config.bonds.earlyRedemptionFeeBps);
    await tx
      .update(bankBonds)
      .set({ status: "redeemed", settledAt: now, principalReturned: returned, feePaid: fee, yieldPaid: 0 })
      .where(eq(bankBonds.id, bond.id));
    // Principal (less the fee) is a transfer back to the bank; the fee is the
    // `bond_early_fee` sink recorded below, parked in the pool in full.
    const [updated] = await tx
      .update(players)
      .set({ bankCredits: sql`${players.bankCredits} + ${returned}` })
      .where(eq(players.id, input.player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: bond.galaxyId, category: "bond_early_fee", amount: fee, now });
    await feedBankPool(tx, bond.galaxyId, fee, now);
    return { player: updated!, returned, fee };
  });
}

/** Console: the galaxy's pool + outstanding bonds (Economy ledger page). */
export async function bankPoolSummary(
  db: Db,
  galaxyId: string
): Promise<BankPoolState & { outstandingPrincipal: number; outstandingBonds: number; outstandingYieldCap: number; holders: number }> {
  const [pool, outstanding, [agg]] = await Promise.all([
    readBankPool(db, galaxyId),
    outstandingBondPrincipal(db, galaxyId),
    db
      .select({
        cap: sql<number>`coalesce(sum(${bankBonds.principal} * ${bankBonds.yieldCapBps} / 10000), 0)::bigint`,
        holders: sql<number>`count(distinct ${bankBonds.playerId})::int`,
      })
      .from(bankBonds)
      .where(and(eq(bankBonds.galaxyId, galaxyId), eq(bankBonds.status, "active"))),
  ]);
  return {
    ...pool,
    outstandingPrincipal: outstanding.principal,
    outstandingBonds: outstanding.count,
    outstandingYieldCap: Number(agg?.cap ?? 0),
    holders: Number(agg?.holders ?? 0),
  };
}
