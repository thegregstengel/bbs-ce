/**
 * Built-in accounts, the console's half (AUTH_MODE=local) — what
 * `admin.accounts.*` does in the database: find accounts, issue a one-time
 * reset code, disable or enable an account, and end all of its sessions.
 *
 * The router (routers/adminAccounts.ts) owns who may call these and writes
 * the audit rows; this module owns the rows themselves. The player's half —
 * signing in, changing a password, redeeming a code — is repos/localAccounts.ts,
 * and the lock order described there holds here too: the account's row first.
 *
 * WHAT LEAVES THIS MODULE. `AccountSummary` is the whole of what the console
 * may learn about an account. It is built field by field from named columns:
 * no password hash, no refresh-token hash, no reset-code hash and no session
 * id is ever selected here, so none can leak by accident. (A session id by
 * itself can end that session — see repos/localAccounts.ts.) The one secret
 * that does leave is a freshly issued reset code, returned once to the caller
 * and stored only as a hash.
 */
import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { ADMIN_ROLES, normalizeLoginName, type AdminRole } from "@bbs/contracts";
import { adminUsers, authResetCodes, authSessions, localAccounts, users, type Db } from "@bbs/db";
import { accessCutoffs } from "../auth/accessCutoff.js";
import { RESET_CODE_BYTES, RESET_CODE_MAX_ATTEMPTS, RESET_CODE_TTL_MS, formatResetCode, hashResetCode, normalizeResetCode } from "../auth/resetCode.js";
import { persistAccessCutoff, revokeAllSessions, type Tx } from "./localAccounts.js";

/** Everything the console may see of one built-in account. */
export interface AccountSummary {
  uid: string;
  loginName: string;
  displayName: string | null;
  consoleRole: AdminRole | null;
  createdAt: Date;
  passwordChangedAt: Date;
  disabledAt: Date | null;
  /** Only while it is still in the future. */
  lockedUntil: Date | null;
  failedAttempts: number;
  activeSessions: number;
  lastUsedAt: Date | null;
  resetCodeExpiresAt: Date | null;
}

function asAdminRole(role: string | null): AdminRole | null {
  return role !== null && (ADMIN_ROLES as readonly string[]).includes(role) ? (role as AdminRole) : null;
}

/**
 * Accounts whose login name starts with `loginNamePrefix`, or the one account
 * with `uid`; with neither, the first `limit` by login name.
 */
export async function listAccounts(
  db: Db,
  input: { loginNamePrefix?: string | undefined; uid?: string | undefined; limit: number; now: Date }
): Promise<AccountSummary[]> {
  const prefix = input.loginNamePrefix === undefined ? "" : normalizeLoginName(input.loginNamePrefix);
  const filters = [
    // starts_with() takes the prefix as plain text, so `_` and `%` in it mean
    // themselves (`_` is a legal login-name character) and nothing needs escaping.
    prefix ? sql`starts_with(${localAccounts.loginName}, ${prefix})` : undefined,
    input.uid ? eq(localAccounts.uid, input.uid) : undefined,
  ].filter((f): f is NonNullable<typeof f> => f !== undefined);

  const accounts = await db
    .select({
      uid: localAccounts.uid,
      loginName: localAccounts.loginName,
      createdAt: localAccounts.createdAt,
      passwordChangedAt: localAccounts.passwordChangedAt,
      disabledAt: localAccounts.disabledAt,
      lockedUntil: localAccounts.lockedUntil,
      failedAttempts: localAccounts.failedAttempts,
      displayName: users.displayName,
      consoleRole: adminUsers.role,
    })
    .from(localAccounts)
    .leftJoin(users, eq(users.id, localAccounts.uid))
    .leftJoin(adminUsers, eq(adminUsers.userId, localAccounts.uid))
    .where(filters.length > 0 ? and(...filters) : undefined)
    .orderBy(asc(localAccounts.loginName))
    .limit(input.limit);
  if (accounts.length === 0) return [];
  const uids = accounts.map((a: (typeof accounts)[number]) => a.uid);

  // Per account: how many sessions can still refresh, and the latest use of any.
  const sessionStats = await db
    .select({
      uid: authSessions.uid,
      active: sql<number>`(count(*) filter (where ${authSessions.revokedAt} is null and ${authSessions.expiresAt} > ${input.now.toISOString()}::timestamptz))::int`,
      // mapWith: read the aggregate back through the column's own decoder (a Date).
      lastUsedAt: sql<Date | null>`max(${authSessions.lastUsedAt})`.mapWith(authSessions.lastUsedAt),
    })
    .from(authSessions)
    .where(inArray(authSessions.uid, uids))
    .groupBy(authSessions.uid);
  const sessionsByUid = new Map<string, { active: number; lastUsedAt: Date | null }>();
  for (const row of sessionStats as Array<{ uid: string; active: number; lastUsedAt: Date | null }>) sessionsByUid.set(row.uid, row);

  // Per account: its reset code, if it has one that would still be accepted.
  const openCodes = await db
    .select({ uid: authResetCodes.uid, expiresAt: authResetCodes.expiresAt })
    .from(authResetCodes)
    .where(
      and(
        inArray(authResetCodes.uid, uids),
        isNull(authResetCodes.usedAt),
        gt(authResetCodes.expiresAt, input.now),
        lt(authResetCodes.attempts, RESET_CODE_MAX_ATTEMPTS)
      )
    );
  const codeExpiryByUid = new Map<string, Date>();
  for (const row of openCodes as Array<{ uid: string; expiresAt: Date }>) codeExpiryByUid.set(row.uid, row.expiresAt);

  return accounts.map((a: (typeof accounts)[number]): AccountSummary => {
    const sessions = sessionsByUid.get(a.uid);
    return {
      uid: a.uid,
      loginName: a.loginName,
      displayName: a.displayName,
      consoleRole: asAdminRole(a.consoleRole),
      createdAt: a.createdAt,
      passwordChangedAt: a.passwordChangedAt,
      disabledAt: a.disabledAt,
      lockedUntil: a.lockedUntil && a.lockedUntil.getTime() > input.now.getTime() ? a.lockedUntil : null,
      failedAttempts: a.failedAttempts,
      activeSessions: sessions?.active ?? 0,
      lastUsedAt: sessions?.lastUsedAt ?? null,
      resetCodeExpiresAt: codeExpiryByUid.get(a.uid) ?? null,
    };
  });
}

/** The account a console action names, with its holder's console role — or null when there is no such account. */
export async function findAccountForConsole(
  db: Db,
  uid: string
): Promise<{ uid: string; loginName: string; consoleRole: AdminRole | null } | null> {
  const [row] = await db
    .select({ uid: localAccounts.uid, loginName: localAccounts.loginName, consoleRole: adminUsers.role })
    .from(localAccounts)
    .leftJoin(adminUsers, eq(adminUsers.userId, localAccounts.uid))
    .where(eq(localAccounts.uid, uid))
    .limit(1);
  return row ? { uid: row.uid, loginName: row.loginName, consoleRole: asAdminRole(row.consoleRole) } : null;
}

/** Lock the account's row for the rest of the transaction; false when there is no such account. */
async function lockAccount(tx: Tx, uid: string): Promise<boolean> {
  const rows = await tx.select({ uid: localAccounts.uid }).from(localAccounts).where(eq(localAccounts.uid, uid)).for("update");
  return rows.length > 0;
}

/**
 * Issue a one-time reset code for an account, replacing any unused one it
 * already had (an account has at most one — the table's partial unique index).
 * Returns the code in clear; it exists nowhere else. Null when there is no
 * such account.
 *
 * Nothing about the account changes until the code is redeemed: the password
 * still works and the sessions stay signed in.
 */
export async function issueResetCode(
  db: Db,
  input: { uid: string; issuedBy: string; now: Date }
): Promise<{ codeId: string; code: string; expiresAt: Date } | null> {
  const code = formatResetCode(randomBytes(RESET_CODE_BYTES));
  // Hash the spelling a player's typing is reduced to — the same function the
  // redeem path uses, so the two cannot drift apart.
  const codeHash = hashResetCode(normalizeResetCode(code)!);
  const expiresAt = new Date(input.now.getTime() + RESET_CODE_TTL_MS);
  return db.transaction(async (tx: Tx) => {
    if (!(await lockAccount(tx, input.uid))) return null;
    await tx.delete(authResetCodes).where(and(eq(authResetCodes.uid, input.uid), isNull(authResetCodes.usedAt)));
    const [row] = await tx
      .insert(authResetCodes)
      .values({ uid: input.uid, codeHash, createdAt: input.now, expiresAt, issuedBy: input.issuedBy })
      .returning({ id: authResetCodes.id });
    return { codeId: row!.id, code, expiresAt };
  });
}

/**
 * Disable or enable an account. Disabling also revokes every session and cuts
 * off the account's access tokens, so it takes effect on the next request
 * (auth/accessCutoff.ts says what "at once" does and does not cover).
 * Enabling only clears the flag: the player signs in again.
 *
 * Asking for the state an account is already in changes nothing (the original
 * `disabled_at` is kept). Null when there is no such account.
 */
export async function setAccountDisabled(
  db: Db,
  input: { uid: string; disabled: boolean; now: Date }
): Promise<{ before: Date | null; after: Date | null; sessionsRevoked: number } | null> {
  const result = await db.transaction(async (tx: Tx) => {
    const [account] = await tx
      .select({ disabledAt: localAccounts.disabledAt })
      .from(localAccounts)
      .where(eq(localAccounts.uid, input.uid))
      .for("update");
    if (!account) return null;
    const before = account.disabledAt;
    if (!input.disabled) {
      if (before) await tx.update(localAccounts).set({ disabledAt: null }).where(eq(localAccounts.uid, input.uid));
      return { before, after: null, sessionsRevoked: 0 };
    }
    const after = before ?? input.now;
    if (!before) await tx.update(localAccounts).set({ disabledAt: after }).where(eq(localAccounts.uid, input.uid));
    // Also when it was already disabled: there should be no live session, and
    // if one exists anyway this is the moment to end it.
    const sessionsRevoked = await revokeAllSessions(tx, input.uid, input.now);
    const cutoffSeconds = await persistAccessCutoff(tx, input.uid, Date.now());
    return { before, after, sessionsRevoked, cutoffSeconds };
  });
  // After the commit, so the cutoff is later than any token issued before it.
  if (result && input.disabled && "cutoffSeconds" in result && result.cutoffSeconds !== undefined) {
    accessCutoffs.record(input.uid, result.cutoffSeconds, Date.now());
  }
  return result ? { before: result.before, after: result.after, sessionsRevoked: result.sessionsRevoked } : null;
}

/**
 * "Sign out everywhere": revoke every session of an account and cut off its
 * access tokens. The password is untouched, so the player can sign in again
 * straight away. Returns how many sessions were ended; null when there is no
 * such account.
 */
export async function revokeAccountSessions(db: Db, input: { uid: string; now: Date }): Promise<number | null> {
  const outcome = await db.transaction(async (tx: Tx) => {
    if (!(await lockAccount(tx, input.uid))) return null;
    const revoked = await revokeAllSessions(tx, input.uid, input.now);
    const cutoffSeconds = await persistAccessCutoff(tx, input.uid, Date.now());
    return { revoked, cutoffSeconds };
  });
  if (outcome !== null) accessCutoffs.record(input.uid, outcome.cutoffSeconds, Date.now());
  return outcome?.revoked ?? null;
}
