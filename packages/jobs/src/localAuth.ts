/**
 * Housekeeping for built-in accounts (AUTH_MODE=local): delete the rows that
 * can no longer do anything.
 *
 * Sign-in already removes the signing-in account's own expired sessions; this
 * is the sweep for everything else — accounts that never come back, sessions
 * that were revoked, reset codes that were used or ran out. Without it those
 * tables only ever grow.
 *
 * Rows are kept for LOCAL_AUTH_RETENTION_MS after they die, not deleted the
 * moment they do: the console shows when an account was last used, and that
 * comes from its session rows. A dead row is inert in the meantime — a
 * revoked or expired session cannot refresh, a used or expired code cannot be
 * redeemed — so the delay changes nothing about what works.
 *
 * Safe to run at any time and any number of times. On the hosted game the
 * tables are empty and the worker does not call it (see apps/worker).
 */
import { isNotNull, lt, or, and } from "drizzle-orm";
import { authResetCodes, authSessions, type Db } from "@bbs/db";

/** How long a dead session or reset code is kept before it is deleted. */
export const LOCAL_AUTH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export async function pruneLocalAuth(db: Db, now: Date): Promise<{ sessions: number; resetCodes: number }> {
  const before = new Date(now.getTime() - LOCAL_AUTH_RETENTION_MS);
  const sessions = await db
    .delete(authSessions)
    .where(or(lt(authSessions.expiresAt, before), and(isNotNull(authSessions.revokedAt), lt(authSessions.revokedAt, before))))
    .returning({ id: authSessions.id });
  const resetCodes = await db
    .delete(authResetCodes)
    .where(or(lt(authResetCodes.expiresAt, before), and(isNotNull(authResetCodes.usedAt), lt(authResetCodes.usedAt, before))))
    .returning({ id: authResetCodes.id });
  return { sessions: sessions.length, resetCodes: resetCodes.length };
}
