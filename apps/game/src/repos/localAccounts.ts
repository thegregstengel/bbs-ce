/**
 * Built-in accounts repository (AUTH_MODE=local) — `local_accounts`,
 * `auth_sessions` and the player's half of `auth_reset_codes`.
 *
 * The `auth.*` router owns the wire (mode gate, input rules, transport); this
 * module owns what happens in the database: creating an account, checking a
 * password, changing it, and the life of a session. The console's half
 * (finding accounts, issuing reset codes, disabling) is
 * repos/localAccountAdmin.ts. The hosted game never calls any of it — these
 * tables stay empty there.
 *
 * PASSWORD CHECKS, in one place (`checkPassword`): every check goes through
 * the hash gate (auth/hashGate.ts — at most two hashes at once), spends
 * exactly one hash whatever the outcome, and is counted against the account's
 * lockout (auth/lockout.ts) BEFORE the hash runs. Unknown login, wrong
 * password and locked account are one failure with one answer.
 *
 * THE ACCOUNT ROW IS LOCKED FIRST: every transaction here and in
 * localAccountAdmin.ts that changes an account, its sessions or its reset
 * codes begins by updating or locking the `local_accounts` row. That lock is
 * what makes "change the password" and "sign in with the old one" unable to
 * both win, and taking it first everywhere is what keeps two such
 * transactions from deadlocking.
 *
 * SESSIONS, in one place:
 *   - sign-up / sign-in  → a new `auth_sessions` row and its first refresh
 *                          token.
 *   - refresh            → the row's secret is REPLACED (rotation) and its
 *                          expiry moves 60 days out. The old token is dead
 *                          from that moment.
 *   - a dead token shows up again → the whole session is revoked. Someone is
 *                          holding a copy: either a thief used it first, or a
 *                          thief is using it now. Either way the safe answer
 *                          is that both parties sign in again. (The cost: two
 *                          browser tabs that refresh at the same instant can
 *                          sign each other out — a client must not run two
 *                          refreshes of one session at once.)
 *   - sign-out           → the session is revoked, but only for a caller who
 *                          presents its LIVE token (id and secret both match).
 *   - password change, reset code, disable, "sign out everywhere"
 *                        → EVERY session of the account is revoked, and its
 *                          access tokens are refused from that moment
 *                          (auth/accessCutoff.ts).
 *
 * WHAT A SESSION ID ALONE IS WORTH. A refresh token names its session by id
 * (see auth/refreshToken.ts). The id by itself cannot authenticate anything
 * and cannot sign anyone out. It can do exactly one thing: presented to
 * `auth.refresh` with a wrong secret, it is indistinguishable from the "dead
 * token" case above, so it ends that session (the owner signs in again;
 * nothing is disclosed and no token is issued). That is the price of reuse
 * detection with one stored hash per session. Session ids are 122 random
 * bits and appear nowhere but inside the refresh token — keep it that way:
 * never log them, never put them in an access token, and show them in a
 * console only to someone already allowed to revoke that session.
 */
import { randomBytes } from "node:crypto";
import { and, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { adminMayManageAccount, adminRoleAtLeast, type AdminRole } from "@bbs/contracts";
import { adminUsers, authResetCodes, authSessions, localAccounts, type Db } from "@bbs/db";
import { accessCutoffs } from "../auth/accessCutoff.js";
import { ACCESS_TOKEN_TTL_SECONDS } from "../auth/accessToken.js";
import { passwordHashGate } from "../auth/hashGate.js";
import { LOCKOUT_BASE_SECONDS, LOCKOUT_FORGET_MS, LOCKOUT_MAX_SECONDS, LOCKOUT_THRESHOLD } from "../auth/lockout.js";
import { PASSWORD_SALT_BYTES, hashPassword, verifyPassword } from "../auth/password.js";
import { RESET_CODE_MAX_ATTEMPTS, hashResetCode, normalizeResetCode, resetCodeHashesEqual } from "../auth/resetCode.js";
import {
  REFRESH_SECRET_BYTES,
  REFRESH_TOKEN_TTL_MS,
  formatRefreshToken,
  hashRefreshSecret,
  parseRefreshToken,
} from "../auth/refreshToken.js";

/**
 * Who the `bbs` command is, in `auth_reset_codes.issued_by` and in
 * `audit_log.actor_user_id`: someone with a shell on the server and the
 * database's credentials — who could rewrite a password hash directly, so a
 * reset code from them is honoured without a role check.
 *
 * It cannot be forged through the API: the console writes the caller's own
 * uid as the issuer, and a built-in account's uid is always `l_` + 32 hex
 * characters (a CHECK on `local_accounts`), never this.
 */
export const CLI_ACTOR = "bbs-cli";

export type LocalAccountRow = typeof localAccounts.$inferSelect;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Failures the router maps to its own codes and player-facing sentences. */
export class LocalAuthError extends Error {
  constructor(
    public readonly code: "LOGIN_TAKEN" | "BAD_CREDENTIALS" | "ACCOUNT_DISABLED" | "SESSION_INVALID" | "RESET_CODE_INVALID"
  ) {
    super(code);
  }
}

/** A signed-in session, minus the access token (the router mints that). */
export interface IssuedSession {
  uid: string;
  loginName: string;
  /** The token to hand the client — the only time it exists outside the client. */
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

/** `l_` + 128 random bits in hex. The `l_` keeps these apart from Firebase uids. */
function newUid(): string {
  return `l_${randomBytes(16).toString("hex")}`;
}

async function insertSession(
  db: Db | Tx,
  input: { uid: string; clientFamily: string; now: Date }
): Promise<{ refreshToken: string; refreshTokenExpiresAt: Date }> {
  const secret = randomBytes(REFRESH_SECRET_BYTES);
  const refreshTokenExpiresAt = new Date(input.now.getTime() + REFRESH_TOKEN_TTL_MS);
  const [session] = await db
    .insert(authSessions)
    .values({
      uid: input.uid,
      refreshTokenHash: hashRefreshSecret(secret),
      createdAt: input.now,
      lastUsedAt: input.now,
      expiresAt: refreshTokenExpiresAt,
      clientFamily: input.clientFamily,
    })
    .returning({ id: authSessions.id });
  return { refreshToken: formatRefreshToken(session!.id, secret), refreshTokenExpiresAt };
}

/**
 * Create an account and its first session. `loginName` must already be in
 * stored form (lower-case, pattern-checked) — the table's CHECK refuses
 * anything else. Throws LOGIN_TAKEN when the name is in use.
 *
 * Does NOT create the `users` row: that is `player.bootstrap`'s job in both
 * auth modes, when the player chooses a captain name.
 */
export async function createAccountWithSession(
  db: Db,
  input: { loginName: string; password: string; clientFamily: string; now: Date }
): Promise<IssuedSession> {
  // A cheap look first, so a name that is plainly taken does not cost a
  // password hash. Not the decision — the insert below is.
  const [taken] = await db
    .select({ uid: localAccounts.uid })
    .from(localAccounts)
    .where(eq(localAccounts.loginName, input.loginName))
    .limit(1);
  if (taken) throw new LocalAuthError("LOGIN_TAKEN");

  // Hash before opening the transaction: half a second of CPU has no
  // business holding a database connection.
  const passwordHash = await passwordHashGate.run(() => hashPassword(input.password, randomBytes(PASSWORD_SALT_BYTES)));
  const issued = await db.transaction((tx: Tx) =>
    insertAccountWithSession(tx, { loginName: input.loginName, passwordHash, clientFamily: input.clientFamily, now: input.now })
  );
  if (!issued) throw new LocalAuthError("LOGIN_TAKEN");
  return issued;
}

/**
 * The two inserts that make an account and its first session, inside a
 * transaction the caller opened. Null when the login name is taken. Sign-up
 * (above) is one caller; the other is the first-owner claim of a self-hosted
 * server (repos/setup.ts), which adds the captain and the owner role in the
 * same transaction. `passwordHash` is already hashed — never hash while a
 * transaction is open.
 */
export async function insertAccountWithSession(
  tx: Tx,
  input: { loginName: string; passwordHash: string; clientFamily: string; now: Date }
): Promise<IssuedSession | null> {
  const uid = newUid();
  // The unique index on login_name is the last word on "taken": two
  // sign-ups racing for one name cannot both insert a row.
  const inserted = await tx
    .insert(localAccounts)
    .values({ uid, loginName: input.loginName, passwordHash: input.passwordHash, createdAt: input.now, passwordChangedAt: input.now })
    .onConflictDoNothing({ target: localAccounts.loginName })
    .returning({ uid: localAccounts.uid });
  if (inserted.length === 0) return null;
  const session = await insertSession(tx, { uid, clientFamily: input.clientFamily, now: input.now });
  return { uid, loginName: input.loginName, ...session };
}

/**
 * A hash to check against when the login does not exist, so "no such login"
 * costs the same password hash as "wrong password" and the two cannot be told
 * apart by timing. Made once, on first use, from random bytes nobody knows.
 */
let decoyHash: Promise<string> | null = null;
function getDecoyHash(): Promise<string> {
  decoyHash ??= hashPassword(randomBytes(32).toString("hex"), randomBytes(PASSWORD_SALT_BYTES));
  return decoyHash;
}

/**
 * Count one password attempt against the account and say whether it may be
 * checked at all. ONE UPDATE, so it is atomic: it matches only while the
 * account is not locked, and in the same statement adds the attempt and — once
 * the count reaches the threshold — sets the lock. Any number of requests
 * arriving together are each counted, and the ones after the lock is set are
 * turned away without being checked.
 *
 * The attempt is counted BEFORE the password is checked ("charged up front");
 * a success then resets the count. Counting afterwards would let a burst of
 * guesses all be checked during the half second the first one takes to hash.
 *
 * The arithmetic is auth/lockout.ts's `lockoutSeconds`, written in SQL; an
 * integration test walks the ladder and holds the two to the same numbers.
 */
async function admitPasswordAttempt(db: Db, uid: string, now: Date): Promise<boolean> {
  const nowIso = now.toISOString();
  const forgetBefore = new Date(now.getTime() - LOCKOUT_FORGET_MS).toISOString();
  // A lock that ended long ago is forgotten: this attempt is number 1 again.
  // (`locked_until < …` is NULL, so false, for an account that was never locked.)
  const attempts = sql`(case when ${localAccounts.lockedUntil} < ${forgetBefore}::timestamptz then 1 else ${localAccounts.failedAttempts} + 1 end)`;
  const lockSeconds = sql`least(${LOCKOUT_MAX_SECONDS}::float8, ${LOCKOUT_BASE_SECONDS}::float8 * power(2::float8, least(${attempts} - ${LOCKOUT_THRESHOLD}::int, 20)))`;
  const admitted = await db
    .update(localAccounts)
    .set({
      failedAttempts: attempts,
      lockedUntil: sql`case when ${attempts} >= ${LOCKOUT_THRESHOLD}::int then ${nowIso}::timestamptz + make_interval(secs => ${lockSeconds}) else null end`,
    })
    .where(and(eq(localAccounts.uid, uid), or(isNull(localAccounts.lockedUntil), lte(localAccounts.lockedUntil, now))))
    .returning({ uid: localAccounts.uid });
  return admitted.length > 0;
}

/**
 * Is `password` the account's password? The one place a password is checked.
 *
 *   - no such account → a hash is spent against the decoy; false.
 *   - account locked  → a hash is spent against the account's own hash and
 *                       the result is thrown away; false. A RIGHT password
 *                       fails here exactly like a wrong one, and the attempt
 *                       neither counts nor extends the lock.
 *   - otherwise       → the attempt is counted, then checked.
 *
 * Every path costs one hash, so the three cannot be told apart by timing, and
 * all of it happens inside the hash gate, so a refusal for being too busy
 * (HashGateBusyError) comes before anything is counted against the account.
 *
 * A `true` here is not yet a sign-in: the caller confirms it in a transaction
 * (see `signInWithPassword`), which is also what resets the count.
 */
async function checkPassword(db: Db, account: LocalAccountRow | undefined, password: string, now: Date): Promise<boolean> {
  return passwordHashGate.run(async () => {
    if (!account) {
      await verifyPassword(password, await getDecoyHash());
      return false;
    }
    const admitted = await admitPasswordAttempt(db, account.uid, now);
    const matches = await verifyPassword(password, account.passwordHash);
    return admitted && matches;
  });
}

/**
 * Advance `local_accounts.token_not_before` monotonically by whole seconds so
 * access-token cutoffs survive a server restart and stay in lockstep with
 * `accessCutoffs`. Returns the cutoff epoch second written.
 */
export async function persistAccessCutoff(tx: Tx, uid: string, nowMs: number = Date.now()): Promise<number> {
  const nowSec = Math.floor(nowMs / 1000);
  const [row] = await tx
    .update(localAccounts)
    .set({
      tokenNotBefore: sql`greatest(
        to_timestamp(${nowSec}),
        coalesce(date_trunc('second', ${localAccounts.tokenNotBefore}) + interval '1 second', to_timestamp(0))
      )`,
    })
    .where(eq(localAccounts.uid, uid))
    .returning({ tokenNotBefore: localAccounts.tokenNotBefore });
  return row?.tokenNotBefore ? Math.floor(row.tokenNotBefore.getTime() / 1000) : nowSec;
}

/**
 * Hydrate the in-memory `accessCutoffs` table once at boot from persisted
 * `local_accounts.token_not_before` (and recent `disabled_at` rows predating
 * `token_not_before`). Called only in `AUTH_MODE=local`.
 */
export async function hydrateAccessCutoffs(db: Db, nowMs: number = Date.now()): Promise<number> {
  // Include a 60s skew margin; `accessCutoffs.hydrate` drops spent entries.
  const windowStart = new Date(nowMs - (ACCESS_TOKEN_TTL_SECONDS + 60) * 1000);
  const rows = await db
    .select({
      uid: localAccounts.uid,
      tokenNotBefore: localAccounts.tokenNotBefore,
      disabledAt: localAccounts.disabledAt,
    })
    .from(localAccounts)
    .where(
      or(
        gte(localAccounts.tokenNotBefore, windowStart),
        and(isNull(localAccounts.tokenNotBefore), gte(localAccounts.disabledAt, windowStart))
      )
    );
  return accessCutoffs.hydrate(
    rows
      .map((r) => {
        const ts = r.tokenNotBefore ?? r.disabledAt;
        return ts ? { uid: r.uid, cutoffSeconds: Math.floor(ts.getTime() / 1000) } : null;
      })
      .filter((entry): entry is { uid: string; cutoffSeconds: number } => entry !== null),
    nowMs
  );
}

/**
 * Revoke every live session of an account; returns how many. Call it inside a
 * transaction that has ALREADY locked the account's row (see the file header).
 */
export async function revokeAllSessions(tx: Tx, uid: string, now: Date): Promise<number> {
  const revoked = await tx
    .update(authSessions)
    .set({ revokedAt: now })
    .where(and(eq(authSessions.uid, uid), isNull(authSessions.revokedAt)))
    .returning({ id: authSessions.id });
  return revoked.length;
}

/**
 * Check a login name + password and open a session.
 *
 * Unknown login, wrong password and a locked account are ONE failure
 * (BAD_CREDENTIALS) and take the same time. A disabled account is reported as
 * such only AFTER the password checked out, so it tells nothing to someone
 * who does not already hold the password.
 */
export async function signInWithPassword(
  db: Db,
  input: { loginName: string; password: string; clientFamily: string; now: Date }
): Promise<IssuedSession> {
  const [account] = await db.select().from(localAccounts).where(eq(localAccounts.loginName, input.loginName)).limit(1);
  const passwordOk = await checkPassword(db, account, input.password, input.now);
  if (!account || !passwordOk) throw new LocalAuthError("BAD_CREDENTIALS");

  const issued = await db.transaction(async (tx: Tx): Promise<IssuedSession | null> => {
    // The password was checked against a hash read half a second ago. This
    // UPDATE takes the account's row lock and matches only if that hash is
    // STILL the account's — so a sign-in with the old password cannot slip a
    // new session in beside a password change that was happening meanwhile.
    // It is also the "success resets the lockout" step.
    const [confirmed] = await tx
      .update(localAccounts)
      .set({ failedAttempts: 0, lockedUntil: null })
      .where(and(eq(localAccounts.uid, account.uid), eq(localAccounts.passwordHash, account.passwordHash)))
      .returning({ disabledAt: localAccounts.disabledAt });
    if (!confirmed) return null;
    if (confirmed.disabledAt) throw new LocalAuthError("ACCOUNT_DISABLED");

    // Housekeeping while we are here: this account's sessions that ran out.
    await tx.delete(authSessions).where(and(eq(authSessions.uid, account.uid), lt(authSessions.expiresAt, input.now)));
    const session = await insertSession(tx, { uid: account.uid, clientFamily: input.clientFamily, now: input.now });
    return { uid: account.uid, loginName: account.loginName, ...session };
  });
  if (!issued) throw new LocalAuthError("BAD_CREDENTIALS");
  return issued;
}

/**
 * Change the password of a signed-in account. Needs the CURRENT password,
 * checked exactly as a sign-in checks it (same lockout count, same single
 * failure) — so a stolen access token cannot be used to guess it quickly.
 *
 * On success, in one transaction: the new hash (made with today's cost
 * parameters) and `password_changed_at` are written, the lockout is cleared,
 * EVERY session of the account is revoked, any unused reset code is dropped,
 * and one new session is opened for the caller. Then the account's older
 * access tokens are cut off. The caller is "re-issued", not "kept": telling
 * the caller's session from the others would need its refresh token, and
 * ending them all and starting one is simpler to be sure of.
 */
export async function changePassword(
  db: Db,
  input: { uid: string; currentPassword: string; newPassword: string; clientFamily: string; now: Date }
): Promise<IssuedSession> {
  const [account] = await db.select().from(localAccounts).where(eq(localAccounts.uid, input.uid)).limit(1);
  const passwordOk = await checkPassword(db, account, input.currentPassword, input.now);
  if (!account || !passwordOk) throw new LocalAuthError("BAD_CREDENTIALS");
  if (account.disabledAt) throw new LocalAuthError("ACCOUNT_DISABLED");

  const passwordHash = await passwordHashGate.run(() => hashPassword(input.newPassword, randomBytes(PASSWORD_SALT_BYTES)));
  const outcome = await db.transaction(async (tx: Tx): Promise<{ issued: IssuedSession; cutoffSeconds: number } | null> => {
    // Matches only if the hash we checked is still current and the account
    // was not disabled meanwhile (the same guard as sign-in's).
    const [changed] = await tx
      .update(localAccounts)
      .set({ passwordHash, passwordChangedAt: input.now, failedAttempts: 0, lockedUntil: null })
      .where(
        and(eq(localAccounts.uid, account.uid), eq(localAccounts.passwordHash, account.passwordHash), isNull(localAccounts.disabledAt))
      )
      .returning({ uid: localAccounts.uid });
    if (!changed) return null;
    await revokeAllSessions(tx, account.uid, input.now);
    // The player knew the password after all: a reset code still waiting is void.
    await tx.delete(authResetCodes).where(and(eq(authResetCodes.uid, account.uid), isNull(authResetCodes.usedAt)));
    const cutoffSeconds = await persistAccessCutoff(tx, account.uid, Date.now());
    const session = await insertSession(tx, { uid: account.uid, clientFamily: input.clientFamily, now: input.now });
    return { issued: { uid: account.uid, loginName: account.loginName, ...session }, cutoffSeconds };
  });
  if (!outcome) throw new LocalAuthError("BAD_CREDENTIALS");
  // Record the exact persisted cutoff after commit so in-memory and post-restart
  // behaviour match to the second.
  accessCutoffs.record(account.uid, outcome.cutoffSeconds, Date.now());
  return outcome.issued;
}

/**
 * Is the console user who issued a reset code still allowed to manage this
 * account? Checked again at the moment the code is redeemed, because the code
 * lives for a day and the roster can change in that day:
 *   - an admin issues a code for a player who is then promoted — without this
 *     check the admin would be holding a way into a higher-ranked account;
 *   - an admin is removed from the roster — every code they left behind dies
 *     with their role.
 */
async function issuerMayStillManage(db: Db, issuedBy: string, uid: string): Promise<boolean> {
  // `bbs reset-password` on the box (cli/commands.ts). Not a console user, so
  // there is no role to re-check — and it has to work for an owner, whom
  // nobody on the roster outranks. See CLI_ACTOR for why this cannot be forged.
  if (issuedBy === CLI_ACTOR) return true;
  const roster = await db
    .select({ userId: adminUsers.userId, role: adminUsers.role })
    .from(adminUsers)
    .where(inArray(adminUsers.userId, [issuedBy, uid]));
  const roleOf = (userId: string) => (roster.find((r: (typeof roster)[number]) => r.userId === userId)?.role ?? null) as AdminRole | null;
  const issuerRole = roleOf(issuedBy);
  // "admin" is the tier `admin.accounts.issueResetCode` requires.
  return issuerRole !== null && adminRoleAtLeast(issuerRole, "admin") && adminMayManageAccount(issuerRole, roleOf(uid));
}

/**
 * Trade a sysop-issued reset code for a new password.
 *
 * EVERY way this can fail is one error, RESET_CODE_INVALID — no such login,
 * a code that cannot be a code, the wrong code, an expired one, a used one,
 * one that has been tried too often, or one whose issuer may no longer manage
 * the account. None of those paths hashes a password, so they also cost the
 * same.
 *
 * The attempt is counted BEFORE the code is compared (one conditional UPDATE,
 * the same shape as the lockout): a code can be tried RESET_CODE_MAX_ATTEMPTS
 * times and then it is dead, however many callers try at once.
 *
 * On success, in one transaction: the new password hash is written, the
 * lockout is cleared, the code is marked used and every session is revoked.
 * Then the account's access tokens are cut off. It does NOT sign anyone in,
 * and it does not re-enable a disabled account. Returns the account's uid.
 */
export async function redeemResetCode(
  db: Db,
  input: { loginName: string; code: string; newPassword: string; now: Date }
): Promise<string> {
  const canonical = normalizeResetCode(input.code);
  const [account] = await db
    .select({ uid: localAccounts.uid })
    .from(localAccounts)
    .where(eq(localAccounts.loginName, input.loginName))
    .limit(1);
  if (!account || !canonical) throw new LocalAuthError("RESET_CODE_INVALID");

  const [open] = await db
    .update(authResetCodes)
    .set({ attempts: sql`${authResetCodes.attempts} + 1` })
    .where(
      and(
        eq(authResetCodes.uid, account.uid),
        isNull(authResetCodes.usedAt),
        gt(authResetCodes.expiresAt, input.now),
        lt(authResetCodes.attempts, RESET_CODE_MAX_ATTEMPTS)
      )
    )
    .returning({ id: authResetCodes.id, codeHash: authResetCodes.codeHash, issuedBy: authResetCodes.issuedBy });
  // Constant-time comparison of the two SHA-256 values.
  if (!open || !resetCodeHashesEqual(open.codeHash, hashResetCode(canonical))) throw new LocalAuthError("RESET_CODE_INVALID");
  if (!(await issuerMayStillManage(db, open.issuedBy, account.uid))) throw new LocalAuthError("RESET_CODE_INVALID");

  const passwordHash = await passwordHashGate.run(() => hashPassword(input.newPassword, randomBytes(PASSWORD_SALT_BYTES)));
  const cutoffSeconds = await db.transaction(async (tx: Tx) => {
    // Account row first (the lock order in the file header).
    await tx
      .update(localAccounts)
      .set({ passwordHash, passwordChangedAt: input.now, failedAttempts: 0, lockedUntil: null })
      .where(eq(localAccounts.uid, account.uid));
    // Single use: of two requests carrying the right code, only one finds it
    // still unused. The other throws, which rolls its password write back.
    const [used] = await tx
      .update(authResetCodes)
      .set({ usedAt: input.now })
      .where(and(eq(authResetCodes.id, open.id), isNull(authResetCodes.usedAt)))
      .returning({ id: authResetCodes.id });
    if (!used) throw new LocalAuthError("RESET_CODE_INVALID");
    await revokeAllSessions(tx, account.uid, input.now);
    return persistAccessCutoff(tx, account.uid, Date.now());
  });
  // After the commit — see changePassword.
  accessCutoffs.record(account.uid, cutoffSeconds, Date.now());
  return account.uid;
}

/**
 * Trade a refresh token for a new one (rotation). Throws SESSION_INVALID for
 * every way this can fail — the caller never learns which.
 */
export async function rotateSession(db: Db, input: { refreshToken: string; now: Date }): Promise<IssuedSession> {
  const presented = parseRefreshToken(input.refreshToken);
  if (!presented) throw new LocalAuthError("SESSION_INVALID");

  const secret = randomBytes(REFRESH_SECRET_BYTES);
  const refreshTokenExpiresAt = new Date(input.now.getTime() + REFRESH_TOKEN_TTL_MS);
  // ONE conditional UPDATE is the whole rotation: it succeeds only if the
  // presented secret is still the session's current one, and the session is
  // neither revoked nor expired. Two requests carrying the same token cannot
  // both match — the second sees the hash the first one wrote.
  const [rotated] = await db
    .update(authSessions)
    .set({ refreshTokenHash: hashRefreshSecret(secret), lastUsedAt: input.now, expiresAt: refreshTokenExpiresAt })
    .where(
      and(
        eq(authSessions.id, presented.sessionId),
        eq(authSessions.refreshTokenHash, presented.secretHash),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, input.now)
      )
    )
    .returning({ uid: authSessions.uid });

  if (!rotated) {
    // The token names a session but is not its live token: already used
    // (see the file header), expired, or revoked. Shut the session — a no-op
    // when it does not exist or is already shut.
    await revokeSessionById(db, presented.sessionId, input.now);
    throw new LocalAuthError("SESSION_INVALID");
  }

  const [account] = await db.select().from(localAccounts).where(eq(localAccounts.uid, rotated.uid)).limit(1);
  if (!account || account.disabledAt) {
    await revokeSessionById(db, presented.sessionId, input.now);
    throw new LocalAuthError("SESSION_INVALID");
  }
  return {
    uid: account.uid,
    loginName: account.loginName,
    refreshToken: formatRefreshToken(presented.sessionId, secret),
    refreshTokenExpiresAt,
  };
}

/**
 * Shut a session by its id alone. ONLY for the refresh path's reuse detection
 * and the disabled-account case above — never for sign-out, which must prove
 * it holds the session's live token (see revokeSession).
 */
async function revokeSessionById(db: Db, sessionId: string, now: Date): Promise<void> {
  await db
    .update(authSessions)
    .set({ revokedAt: now })
    .where(and(eq(authSessions.id, sessionId), isNull(authSessions.revokedAt)));
}

/**
 * Sign-out: revoke the session a refresh token opens — and only that. ONE
 * conditional UPDATE, the same shape as the rotation: it matches only when the
 * session id AND the stored hash of the secret both match the presented token.
 * A token that names a real session with the wrong (or an already-rotated)
 * secret changes nothing, so knowing a session id is not enough to sign
 * someone else out here.
 *
 * Never fails and never says whether anything was revoked — signing out
 * twice, or with a token that was never real, is simply "you are signed out".
 */
export async function revokeSession(db: Db, input: { refreshToken: string; now: Date }): Promise<void> {
  const presented = parseRefreshToken(input.refreshToken);
  if (!presented) return;
  await db
    .update(authSessions)
    .set({ revokedAt: input.now })
    .where(
      and(
        eq(authSessions.id, presented.sessionId),
        eq(authSessions.refreshTokenHash, presented.secretHash),
        isNull(authSessions.revokedAt)
      )
    );
}

/**
 * Remove a built-in account and every session it has. Returns false when
 * there was no such account. (`auth_sessions.uid` also cascades on delete —
 * the explicit delete here is so the intent is readable, the foreign key is
 * so it cannot be forgotten. Reset codes go by the same cascade.)
 *
 * Deliberately NO access-token cutoff: account deletion has to stay
 * retryable with the token that started it (repos/account.ts), so a deleted
 * account's access token runs out its hour, as a deleted Firebase user's does.
 */
export async function deleteLocalAccount(db: Db, uid: string): Promise<boolean> {
  return db.transaction(async (tx: Tx) => {
    await tx.delete(authSessions).where(eq(authSessions.uid, uid));
    const deleted = await tx.delete(localAccounts).where(eq(localAccounts.uid, uid)).returning({ uid: localAccounts.uid });
    return deleted.length > 0;
  });
}
