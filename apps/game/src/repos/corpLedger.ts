/**
 * Corp ledger writer (gap #27) — v1's `corps/{id}/logs`, restored.
 *
 * A shared treasury with no member-visible record of who withdrew what is a
 * trust hole: members cannot hold a leader to account, and a leader cannot
 * prove they took nothing. Every bank movement and every management action
 * writes exactly one row here, IN the transaction that performs the action.
 *
 * This lives in its OWN module rather than in repos/corps.ts because writers
 * exist outside the corp module (fleet loot pays into the treasury) and
 * `corps.ts` already imports `fleet.ts` — a writer exported from corps.ts
 * would close an import cycle. Readers stay in corps.ts, where the
 * membership check and CorpError live.
 */
import { corpLedger, type Db } from "@bbs/db";
import type { CorpLedgerAction } from "@bbs/domain";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface CorpLedgerEntryInput {
  corpId: string;
  galaxyId: string;
  action: CorpLedgerAction;
  /** NULL actor = a system write (the held-port upkeep tick). */
  actorPlayerId?: string | null;
  actorHandle?: string | null;
  /** Signed, corp-relative: positive into the treasury, negative out of it. */
  amount?: number | null;
  targetPlayerId?: string | null;
  targetHandle?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * THE ledger write. It takes a `tx`, never a `Db`, on purpose: every caller
 * must be inside the transaction that performs the action, so a successful
 * action can never lack its record and a rolled-back one can never leave a
 * phantom row. Purely-financial actions must pass `amount` — the DB CHECK
 * refuses such a row without one.
 */
export async function writeCorpLedger(tx: Tx, entry: CorpLedgerEntryInput): Promise<void> {
  await tx.insert(corpLedger).values({
    corpId: entry.corpId,
    galaxyId: entry.galaxyId,
    action: entry.action,
    actorPlayerId: entry.actorPlayerId ?? null,
    actorHandle: entry.actorHandle ?? null,
    amount: entry.amount ?? null,
    targetPlayerId: entry.targetPlayerId ?? null,
    targetHandle: entry.targetHandle ?? null,
    detail: entry.detail ?? {},
  });
}
