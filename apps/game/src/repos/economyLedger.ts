/**
 * The faucet/sink ledger read side (#332) — the console's "Economy ledger".
 * The write side is `recordCreditFlow` (@bbs/jobs); the fold is domain
 * `summarizeCreditLedger`, so the console shows exactly what the domain tests.
 */
import { and, desc, eq, gte } from "drizzle-orm";
import { creditLedgerDaily, type Db } from "@bbs/db";
import { summarizeCreditLedger, type CreditLedgerSummary } from "@bbs/domain";

export interface CreditLedgerView extends CreditLedgerSummary {
  galaxyId: string;
  /** First UTC day in the window (inclusive), `YYYY-MM-DD`. */
  from: string;
  /** Last UTC day in the window (today), `YYYY-MM-DD`. */
  to: string;
}

export async function readCreditLedger(
  db: Db,
  input: { galaxyId: string; days: number; now?: Date }
): Promise<CreditLedgerView> {
  const now = input.now ?? new Date();
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - (input.days - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = await db
    .select({
      day: creditLedgerDaily.day,
      category: creditLedgerDaily.category,
      amount: creditLedgerDaily.amount,
      entries: creditLedgerDaily.entries,
    })
    .from(creditLedgerDaily)
    .where(and(eq(creditLedgerDaily.galaxyId, input.galaxyId), gte(creditLedgerDaily.day, from)))
    .orderBy(desc(creditLedgerDaily.day));
  return { galaxyId: input.galaxyId, from, to, ...summarizeCreditLedger(rows) };
}
