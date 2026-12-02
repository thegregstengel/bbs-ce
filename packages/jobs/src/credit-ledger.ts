/**
 * The faucet/sink ledger — the write half of `credit_ledger_daily` (#332).
 *
 * Lives in @bbs/jobs (like recordXpDaily) because BOTH sides move credits:
 * the game's repos and the jobs package's ticks/claims. One recorder, one
 * table, one shape.
 *
 * There is NO backfill: a flow not recorded here is unattributable forever.
 * The guardrail test `credit-ledger-coverage.test.ts` (apps/game) fails the
 * build when a function writes a credit column without calling this or
 * declaring itself a transfer (`ledger-exempt:` comment).
 */
import { sql, type SQL } from "drizzle-orm";
import { bankPoolFeed, creditFlowKind, type CreditFlowCategory } from "@bbs/domain";
import type { Db } from "@bbs/db";
import { ConfigError, getBankConfig } from "./config.js";
import { feedBankPool } from "./bank.js";

/** Minimal surface so this accepts a Db, a transaction, or a test double. */
type Executor = { execute: (query: SQL) => PromiseLike<unknown> };

export interface CreditFlowRecord {
  galaxyId: string;
  category: CreditFlowCategory;
  /** Credits that flowed — always the positive magnitude; the category fixes the sign. */
  amount: number;
  now?: Date;
}

/**
 * Fold one credit flow into its (galaxy, day, category) bucket.
 *
 * MUST run in the same transaction as the credit write, or a rolled-back
 * write leaves a phantom flow. Zero/negative/non-finite amounts are skipped
 * (a 0-credit loot or an all-bank repair is not a flow).
 */
export async function recordCreditFlow(tx: Executor, input: CreditFlowRecord): Promise<void> {
  if (!Number.isFinite(input.amount) || input.amount <= 0) return;
  const amount = Math.floor(input.amount);
  if (amount <= 0) return;
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  await tx.execute(sql`
    insert into credit_ledger_daily (galaxy_id, day, category, kind, amount, entries)
    values (${input.galaxyId}, ${day}::date, ${input.category}, ${creditFlowKind(input.category)}, ${amount}, 1)
    on conflict (galaxy_id, day, category)
    do update set amount = credit_ledger_daily.amount + excluded.amount, entries = credit_ledger_daily.entries + 1
  `);
  // #382: a configured slice of certain SINKS is parked in the galaxy's bond
  // pool instead of burned — here, so it rides the sink's own transaction at
  // every site that spends into it. The sink row above stays the FULL amount.
  if (creditFlowKind(input.category) === "sink") {
    let share = 0;
    try {
      share = bankPoolFeed(await getBankConfig(tx as unknown as Db, input.galaxyId, input.now), input.category, amount);
    } catch (err) {
      // A bad bank_config must never break a trade/fine/wage: skip the feed, shout.
      if (!(err instanceof ConfigError)) throw err;
      console.error(`[bank] pool feed skipped: ${err.message}`);
    }
    if (share > 0) await feedBankPool(tx, input.galaxyId, share, input.now);
  }
}
