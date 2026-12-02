/**
 * Claiming a self-hosted server (SELF_HOSTED=1) — the database half of
 * `setup.*`, of the unattended variables and of `bbs setup-code`.
 *
 * A server is UNCLAIMED while `admin_users` is empty. Exactly these paths can
 * end that state, and each one is in this file or named here:
 *
 *   1. `claimWithNewAccount` / `claimAsSignedInUser` — the setup code;
 *   2. `createOwnerUnattended` — BBS_SYSOP_LOGIN + BBS_SYSOP_PASSWORD_FILE at
 *      boot (selfhost/unattended.ts);
 *   3. ADMIN_BOOTSTRAP_UID at boot (index.ts) — an environment variable, so
 *      only someone who controls the server's environment can set it;
 *   4. `bbs make-sysop` (cli/commands.ts) — a shell on the server.
 *
 * `admin.admins.bootstrapSelf`, the hosted game's "first caller wins while
 * the roster is empty", is refused on a self-hosted server (routers/admin.ts).
 *
 * ONE WINNER. Every function here that can create the first owner takes
 * `lock table admin_users in exclusive mode` first and counts the rows under
 * that lock — the pattern `bootstrapSelf` uses. Two claims arriving together
 * are serialised by the lock; the second one finds a row and is refused.
 *
 * THE CODE STOPS WORKING THE MOMENT THE SERVER IS CLAIMED, twice over: the
 * claim deletes the `setup_code` row in the transaction that creates the
 * owner, and every claim checks "still no admin" under the lock before it
 * looks at anything else — so a row left behind by some other path (3 or 4)
 * opens nothing.
 */
import { randomBytes } from "node:crypto";
import { eq, lt, sql } from "drizzle-orm";
import { adminUsers, auditLog, authSessions, setupCode, users, type Db } from "@bbs/db";
import { resetCodeHashesEqual } from "../auth/resetCode.js";
import { SETUP_CODE_BYTES, SETUP_CODE_MAX_ATTEMPTS, hashTypedSetupCode, makeSetupCode } from "../auth/setupCode.js";
import { insertAccountWithSession, type IssuedSession, type Tx } from "./localAccounts.js";

/** Failures the router (and the unattended setup) turn into their own words. */
export class SetupError extends Error {
  constructor(
    public readonly code:
      /** Wrong code, no code, a used-up code, or a server that is already claimed — one answer for all four. */
      | "CODE_INVALID"
      /** The login name is in use. Only ever told to a caller who presented the right code. */
      | "LOGIN_TAKEN"
      /** Firebase mode: the caller has no captain yet and sent no name for one. */
      | "CAPTAIN_NAME_REQUIRED"
  ) {
    super(code);
  }
}

/** Is there an owner yet? One indexed look at `admin_users`. */
export async function isClaimed(db: Db): Promise<boolean> {
  const rows = await db.select({ userId: adminUsers.userId }).from(adminUsers).limit(1);
  return rows.length > 0;
}

/** What `setup.status` reports — three yes/no facts, in one round trip. */
export async function readSetupState(db: Db): Promise<{ claimed: boolean; hasSeason: boolean; building: boolean }> {
  const rows = (await db.execute(sql`
    select
      exists (select 1 from admin_users) as claimed,
      exists (select 1 from seasons where status <> 'creating') as has_season,
      exists (select 1 from seasons where status = 'creating') as building
  `)) as unknown as Array<{ claimed: boolean; has_season: boolean; building: boolean }>;
  const row = rows[0]!;
  return { claimed: row.claimed, hasSeason: row.has_season, building: row.building };
}

/**
 * Make a fresh setup code, replacing any earlier one, and return it in clear
 * — the only time it exists outside the sysop's eyes. Null when the server is
 * already claimed (and any leftover code row is removed).
 *
 * Called by the game at every boot of an unclaimed server (`boot`) and by
 * `bbs setup-code` (`cli`). Because only the hash is stored, there is no
 * "show me the current code": asking again always makes a new one, and the
 * previous one stops working.
 */
export async function issueSetupCode(db: Db, input: { issuedBy: "boot" | "cli"; now: Date }): Promise<string | null> {
  const { code, codeHash } = makeSetupCode(randomBytes(SETUP_CODE_BYTES));
  return db.transaction(async (tx: Tx) => {
    await lockRoster(tx);
    await tx.delete(setupCode);
    if (await rosterHasRows(tx)) return null;
    await tx.insert(setupCode).values({ codeHash, issuedBy: input.issuedBy, createdAt: input.now });
    return code;
  });
}

/**
 * Count one try against the current code and say whether `typed` is it.
 * Returns the stored hash on a match — the claim's transaction needs it —
 * and throws CODE_INVALID otherwise.
 *
 * ONE UPDATE, so it is atomic: it matches only while the code has tries left
 * and adds this one in the same statement. The try is counted BEFORE the
 * comparison ("charged up front"), the same shape as the reset code and the
 * account lockout: however many callers arrive together, at most
 * SETUP_CODE_MAX_ATTEMPTS comparisons ever happen per code.
 *
 * Text that cannot be a code at all (wrong length, a character outside the
 * alphabet) is refused without being counted: it is not a guess, and counting
 * it would let a typo'd paste eat the sysop's tries.
 */
export async function admitSetupCode(db: Db, typed: string): Promise<string> {
  const typedHash = hashTypedSetupCode(typed);
  if (!typedHash) throw new SetupError("CODE_INVALID");
  const [row] = await db
    .update(setupCode)
    .set({ attempts: sql`${setupCode.attempts} + 1` })
    .where(lt(setupCode.attempts, SETUP_CODE_MAX_ATTEMPTS))
    .returning({ codeHash: setupCode.codeHash });
  // Constant-time comparison of the two SHA-256 values.
  if (!row || !resetCodeHashesEqual(row.codeHash, typedHash)) throw new SetupError("CODE_INVALID");
  return row.codeHash;
}

// ── inside the claim's transaction ──────────────────────────────────────────

/** The lock that makes "the roster is empty" a fact for the rest of the transaction. */
async function lockRoster(tx: Tx): Promise<void> {
  await tx.execute(sql`lock table admin_users in exclusive mode`);
}

async function rosterHasRows(tx: Tx): Promise<boolean> {
  const rows = await tx.select({ userId: adminUsers.userId }).from(adminUsers).limit(1);
  return rows.length > 0;
}

/**
 * The first two steps of every code claim, in order: the server must still be
 * unclaimed, and the code row must still be the one that was admitted (it is
 * deleted here — single use). Either failing is CODE_INVALID, which rolls the
 * transaction back.
 */
async function spendSetupCode(tx: Tx, codeHash: string): Promise<void> {
  await lockRoster(tx);
  if (await rosterHasRows(tx)) throw new SetupError("CODE_INVALID");
  const spent = await tx.delete(setupCode).where(eq(setupCode.codeHash, codeHash)).returning({ id: setupCode.id });
  if (spent.length === 0) throw new SetupError("CODE_INVALID");
}

/** The captain: the `users` row, with the same audit row `player.bootstrap` writes for a new one. */
async function insertCaptain(tx: Tx, input: { uid: string; email: string | null; captainName: string; now: Date }): Promise<void> {
  await tx.insert(users).values({ id: input.uid, email: input.email, displayName: input.captainName, lastSeenAt: input.now });
  await tx.insert(auditLog).values({
    actorUserId: input.uid,
    action: "auth.bootstrap",
    targetKind: "user",
    targetId: input.uid,
    after: { displayName: input.captainName },
  });
}

/** The owner row and its audit row. `via` says which door was used; no secret is recorded. */
async function insertOwner(
  tx: Tx,
  input: { uid: string; actor: string; createdBy: string; via: "setup-code" | "unattended"; authMode: "local" | "firebase" }
): Promise<void> {
  await tx.insert(adminUsers).values({
    userId: input.uid,
    role: "owner",
    createdBy: input.createdBy,
    notes: input.via === "setup-code" ? "first owner (setup code)" : "first owner (BBS_SYSOP_LOGIN)",
  });
  await tx.insert(auditLog).values({
    actorUserId: input.actor,
    action: "setup.claim",
    targetKind: "admin_user",
    targetId: input.uid,
    before: null,
    after: { role: "owner", via: input.via, authMode: input.authMode },
  });
}

// ── the claims ──────────────────────────────────────────────────────────────

export interface NewOwnerAccount {
  /** Stored form (lower-case, pattern-checked) — the table's CHECK refuses anything else. */
  loginName: string;
  /** Already hashed. Hash BEFORE calling: never while a transaction holds the roster lock. */
  passwordHash: string;
  /** Already validated (`validateName`). */
  captainName: string;
  clientFamily: string;
  now: Date;
}

/**
 * Built-in accounts: the setup code → a new account, its captain and the
 * owner role, in ONE transaction, plus the session that signs the caller in.
 * `codeHash` is what `admitSetupCode` returned.
 */
export async function claimWithNewAccount(db: Db, input: NewOwnerAccount & { codeHash: string }): Promise<IssuedSession> {
  return db.transaction(async (tx: Tx) => {
    await spendSetupCode(tx, input.codeHash);
    return createOwnerAccount(tx, input, "setup-code");
  });
}

/**
 * The unattended variables: the same account, captain and owner role, with no
 * code — the caller is the server's own boot, reading its own environment.
 * Null when the server is already claimed (nothing is changed). Throws
 * LOGIN_TAKEN when an account with that login name exists: an existing
 * account is NEVER promoted here, whoever made it.
 */
export async function createOwnerUnattended(db: Db, input: NewOwnerAccount): Promise<{ uid: string } | null> {
  return db.transaction(async (tx: Tx) => {
    await lockRoster(tx);
    if (await rosterHasRows(tx)) return null;
    // The server is claimed from here on; a code printed earlier is void.
    await tx.delete(setupCode);
    const session = await createOwnerAccount(tx, input, "unattended");
    // Nobody has signed in: the session that comes with a new account has no
    // holder (its token is discarded here), so it is not kept.
    await tx.delete(authSessions).where(eq(authSessions.uid, session.uid));
    return { uid: session.uid };
  });
}

/**
 * `bbs make-sysop <login>` — grant the owner role to an EXISTING account, from
 * a shell on the server (door 4 in the file header). `actor` is the CLI.
 *
 * The account must already have a captain (`admin_users` references `users`).
 * Returns what the role was before (null = not on the roster), or
 * "no-captain" when there is nothing to reference. Making an owner makes the
 * server claimed, so any setup code is removed in the same transaction.
 */
export async function grantOwnerFromShell(
  db: Db,
  input: { uid: string; actor: string }
): Promise<{ before: string | null } | "no-captain"> {
  return db.transaction(async (tx: Tx) => {
    await lockRoster(tx);
    const [captain] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.uid)).limit(1);
    if (!captain) return "no-captain" as const;
    const [existing] = await tx.select({ role: adminUsers.role }).from(adminUsers).where(eq(adminUsers.userId, input.uid)).limit(1);
    await tx.delete(setupCode);
    if (existing?.role === "owner") return { before: "owner" };
    await tx
      .insert(adminUsers)
      .values({ userId: input.uid, role: "owner", createdBy: input.actor, notes: "bbs make-sysop" })
      .onConflictDoUpdate({ target: adminUsers.userId, set: { role: "owner" } });
    await tx.insert(auditLog).values({
      actorUserId: input.actor,
      action: "admins.grant",
      targetKind: "admin_user",
      targetId: input.uid,
      before: existing ? { role: existing.role } : null,
      after: { role: "owner", via: "bbs make-sysop" },
    });
    return { before: existing?.role ?? null };
  });
}

async function createOwnerAccount(tx: Tx, input: NewOwnerAccount, via: "setup-code" | "unattended"): Promise<IssuedSession> {
  const session = await insertAccountWithSession(tx, input);
  if (!session) throw new SetupError("LOGIN_TAKEN");
  await insertCaptain(tx, { uid: session.uid, email: null, captainName: input.captainName, now: input.now });
  await insertOwner(tx, {
    uid: session.uid,
    actor: via === "setup-code" ? session.uid : "env-setup",
    createdBy: via === "setup-code" ? "setup-claim" : "env-setup",
    via,
    authMode: "local",
  });
  return session;
}

/**
 * Bring-your-own Firebase: the caller is already signed in (`uid` comes from
 * a verified token) and presents the setup code; that uid becomes the owner.
 * `captainName` (already validated) is used only if the account has no
 * captain yet — CAPTAIN_NAME_REQUIRED when it has none and none was sent.
 */
export async function claimAsSignedInUser(
  db: Db,
  input: { codeHash: string; uid: string; email: string | null; captainName: string | null; now: Date }
): Promise<void> {
  await db.transaction(async (tx: Tx) => {
    await spendSetupCode(tx, input.codeHash);
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.uid)).limit(1);
    if (!existing) {
      if (!input.captainName) throw new SetupError("CAPTAIN_NAME_REQUIRED");
      await insertCaptain(tx, { uid: input.uid, email: input.email, captainName: input.captainName, now: input.now });
    }
    await insertOwner(tx, { uid: input.uid, actor: input.uid, createdBy: "setup-claim", via: "setup-code", authMode: "firebase" });
  });
}
