/**
 * Built-in accounts — the tables behind `AUTH_MODE=local` (a self-hosted BBS
 * that signs players in itself; self-contained BBS plan §4.2).
 *
 * There is one migration stream, so these tables exist in every environment.
 * On the hosted game (`AUTH_MODE` unset = Firebase) nothing ever writes to
 * them and they stay empty.
 *
 * How they relate to `users`: `local_accounts.uid` is the value that becomes
 * `users.id`, exactly as a Firebase uid does — but the `users` row is still
 * created by `player.bootstrap`, not by sign-up, so there is deliberately NO
 * foreign key between the two. An account that signed up and never chose a
 * captain name has a `local_accounts` row and no `users` row.
 */
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const localAccounts = pgTable(
  "local_accounts",
  {
    /**
     * `l_` + 32 hex characters (128 random bits). The `l_` prefix keeps these
     * apart from Firebase uids: the ones Firebase generates are 28 letters
     * and digits and never contain an underscore.
     */
    uid: text("uid").primaryKey(),
    /**
     * What the player types to sign in. Stored lower-cased (the CHECK below
     * refuses anything else), so the plain unique index is a
     * case-insensitive one. Immutable: no code path updates it.
     */
    loginName: text("login_name").notNull(),
    /**
     * A PHC-format string — `$scrypt$ln=15,r=8,p=3$<salt>$<hash>` — so the
     * cost parameters and the per-account salt travel with the hash, and
     * raising the cost later needs no schema change. Never a password.
     */
    passwordHash: text("password_hash").notNull(),
    /** Optional, and unused until the SMTP milestone: columns only. */
    email: text("email"),
    emailVerified: boolean("email_verified").notNull().default(false),
    /**
     * Lockout bookkeeping (apps/game auth/lockout.ts has the policy).
     * `failed_attempts` counts password checks since the last success;
     * `locked_until` is set once that count reaches the threshold, and while
     * it is in the future no password is checked for this account at all.
     */
    failedAttempts: integer("failed_attempts").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    /** Set = the account cannot sign in or refresh. */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    /**
     * Access tokens issued at or before this second are refused. Persisted
     * alongside the in-memory `accessCutoffs` table so revocations, disables,
     * password changes, and reset-code redemptions survive a server restart.
     */
    tokenNotBefore: timestamp("token_not_before", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("local_accounts_login_name").on(t.loginName),
    index("local_accounts_token_not_before").on(t.tokenNotBefore).where(sql`${t.tokenNotBefore} IS NOT NULL`),
    check("local_accounts_uid_shape", sql`${t.uid} ~ '^l_[0-9a-f]{32}$'`),
    // The same rule as LOGIN_NAME_PATTERN in @bbs/contracts.
    check("local_accounts_login_name_shape", sql`${t.loginName} ~ '^[a-z0-9_-]{3,24}$'`),
    // A stored value that is not a scrypt PHC string is a bug (or a plain
    // password) — refuse it at the door.
    check("local_accounts_password_hash_scheme", sql`${t.passwordHash} like '$scrypt$%'`),
    check("local_accounts_failed_attempts_nonneg", sql`${t.failedAttempts} >= 0`),
    check("local_accounts_verified_needs_email", sql`not ${t.emailVerified} or ${t.email} is not null`),
  ]
);

/**
 * One row per signed-in session (a browser, a phone, a script). The session
 * holds the hash of its CURRENT refresh token; every refresh replaces that
 * hash in place, so the row count does not grow with use.
 *
 * The token itself is never stored. A database dump yields SHA-256 hashes of
 * 256-bit random values, which cannot be turned back into tokens.
 */
export const authSessions = pgTable(
  "auth_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Deleting the account deletes its sessions — the database's rule, not a convention. */
    uid: text("uid")
      .notNull()
      .references(() => localAccounts.uid, { onDelete: "cascade" }),
    /** SHA-256 of the current refresh secret, as 64 hex characters. */
    refreshTokenHash: text("refresh_token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Sign-in, then every refresh. */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    /** Moves forward on every refresh (60 days from the last one). */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Set by sign-out, or when a refresh token that was already used is presented again. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** Collapsed user-agent family (`browser` | `android-okhttp` | `other`) — never the raw user-agent. */
    clientFamily: text("client_family").notNull(),
  },
  (t) => [
    uniqueIndex("auth_sessions_refresh_token_hash").on(t.refreshTokenHash),
    index("auth_sessions_uid").on(t.uid),
    check("auth_sessions_refresh_token_hash_shape", sql`${t.refreshTokenHash} ~ '^[0-9a-f]{64}$'`),
    check("auth_sessions_expires_after_created", sql`${t.expiresAt} > ${t.createdAt}`),
  ]
);

/**
 * One-time password reset codes — the no-email way back into an account. A
 * sysop issues one in the console and reads it to the player; the player
 * trades it, with their login name, for a new password (`auth.redeemResetCode`).
 *
 * The code itself is never stored: this table holds its SHA-256, and the code
 * is 80 random bits, so a database dump cannot be turned back into codes.
 *
 * An account has at most ONE open (unused) code — the partial unique index
 * below — so issuing a new one always replaces the old one.
 */
export const authResetCodes = pgTable(
  "auth_reset_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Deleting the account deletes its codes. */
    uid: text("uid")
      .notNull()
      .references(() => localAccounts.uid, { onDelete: "cascade" }),
    /** SHA-256 of the code (in its normalised spelling), as 64 hex characters. */
    codeHash: text("code_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Set the moment the code is traded for a new password. A used code is dead. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    /**
     * The console user (a `users.id`) who issued it. Plain text with no
     * foreign key, like `audit_log.actor_user_id`: the record of who issued a
     * code must not depend on that user still existing.
     */
    issuedBy: text("issued_by").notNull(),
    /**
     * How many times someone has tried to redeem this code, right or wrong.
     * Counted BEFORE the code is compared, and the code stops working once the
     * count reaches the cap — so it cannot be guessed by trying.
     */
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    uniqueIndex("auth_reset_codes_one_open_per_account").on(t.uid).where(sql`${t.usedAt} IS NULL`),
    check("auth_reset_codes_code_hash_shape", sql`${t.codeHash} ~ '^[0-9a-f]{64}$'`),
    check("auth_reset_codes_expires_after_created", sql`${t.expiresAt} > ${t.createdAt}`),
    check("auth_reset_codes_attempts_nonneg", sql`${t.attempts} >= 0`),
  ]
);

/**
 * The one-time SETUP CODE of an unclaimed self-hosted server (`SELF_HOSTED=1`;
 * self-contained BBS plan §6.1) — what lets exactly one person, the sysop,
 * become the first owner.
 *
 * A server is UNCLAIMED while `admin_users` is empty. While it is, each boot
 * of the game makes a fresh code, prints it once in the server log and stores
 * its SHA-256 here; `setup.claim` trades the code for the first owner. The
 * code itself is never stored (80 random bits, the reset-code format), so a
 * database dump cannot be turned back into one.
 *
 * AT MOST ONE ROW — the boolean primary key that can only be `true`. A new
 * code (the next boot, or `bbs setup-code` on the box) replaces the row; the
 * claim deletes it in the transaction that creates the owner.
 *
 * Why a row and not the game's memory: the `bbs setup-code` command is another
 * process, and it has to be able to hand the sysop a code that works without
 * restarting the game. On the hosted game this table stays empty.
 */
export const setupCode = pgTable(
  "setup_code",
  {
    /** Always true: with the primary key, that is "one row at most". */
    id: boolean("id").primaryKey().default(true),
    /** SHA-256 of the code (in its normalised spelling), as 64 hex characters. */
    codeHash: text("code_hash").notNull(),
    /**
     * Claims tried with this code, right or wrong. Counted BEFORE the code is
     * compared; at the cap the code is dead whoever is asking, so guessing
     * from any number of addresses gets a fixed, tiny number of tries.
     */
    attempts: integer("attempts").notNull().default(0),
    /** `boot` (the game, at start) or `cli` (`bbs setup-code`). */
    issuedBy: text("issued_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("setup_code_single_row", sql`${t.id}`),
    check("setup_code_code_hash_shape", sql`${t.codeHash} ~ '^[0-9a-f]{64}$'`),
    check("setup_code_attempts_nonneg", sql`${t.attempts} >= 0`),
    check("setup_code_issued_by_known", sql`${t.issuedBy} in ('boot', 'cli')`),
  ]
);
