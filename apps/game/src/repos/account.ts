/**
 * Account purge — THE one deletion path, shared by two callers:
 *  - `account.deleteAccount` (self-serve; Play Store compliance), and
 *  - `admin.players.deleteAccount` (support: a player who cannot log in
 *    and asks an operator to remove them).
 *
 * The doctrine lives on routers/account.ts and is unchanged here; this
 * module holds the MECHANICS so the two callers cannot drift apart (one
 * copy of every path — design guardrail). What differs between them is
 * only the confirmation ritual and the audit action; both are inputs.
 *
 * Failure order (deliberate, ported verbatim): scrub pg FIRST, delete Auth
 * LAST. An Auth delete that succeeded before a pg failure would strand an
 * account nobody can log into to retry; the reverse — a repeated pg scrub —
 * is harmless, which is exactly what makes the whole call idempotent.
 */
import { eq } from "drizzle-orm";
import { adminUsers, auditLog, devices, playerSessions, pushTokens, users, type Db } from "@bbs/db";
import { DELETED_ACCOUNT_NAME } from "@bbs/contracts";
import { getActiveEnrollment } from "./players.js";
import { SeasonError, leaveSeason } from "./seasons.js";
import { notifyRevocation } from "../live.js";

export type UserRow = typeof users.$inferSelect;

/** Purge failures the routers map to their own transport codes + copy. */
export class AccountPurgeError extends Error {
  constructor(
    public readonly code: "LEADER_MUST_TRANSFER" | "SEASON_BLOCKED" | "LAST_ADMIN" | "AUTH_UNAVAILABLE" | "AUTH_FAILED",
    message: string,
    public readonly reason?: unknown
  ) {
    super(message);
  }
}

/** firebase-admin rejections carry `code` (sometimes nested in errorInfo). */
function authErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string; errorInfo?: { code?: string } } | undefined;
  return e?.code ?? e?.errorInfo?.code;
}

/**
 * The account as the confirm prompt needs to see it. `alreadyScrubbed` means
 * an earlier attempt got through the pg half — the display name is already
 * gone, so the retry confirms with the literal.
 */
export async function loadAccount(db: Db, uid: string): Promise<{ user: UserRow | undefined; alreadyScrubbed: boolean }> {
  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  return {
    user,
    alreadyScrubbed: !!user && user.email === null && user.displayName === DELETED_ACCOUNT_NAME,
  };
}

/**
 * Leave-the-season → scrub pg (+ audit + revocation) → delete the Auth user.
 * Callers own the confirmation check; this owns everything after it.
 *
 * `force` skips the leader-must-transfer guard (season end's own semantics:
 * the corp dissolves). Self-serve deletion never forces — a player who leads
 * a corp is told to hand it over first.
 */
export async function purgeAccount(
  db: Db,
  input: {
    uid: string;
    /** Audit actor: the account itself (self-serve) or the operator (console). */
    actorUserId: string;
    /** `account.delete` (self-serve) vs `player.deleteAccount` (console). */
    action: string;
    /** Extra audit context. NEVER PII — the uid and handle are the whole story. */
    auditAfter?: Record<string, unknown>;
    authAdmin?: { deleteUser(uid: string): Promise<void> } | undefined;
    force?: boolean;
  }
): Promise<{ scrubbed: boolean }> {
  const { uid } = input;
  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);

  // The LAST console admin cannot be deleted. Deleting it would empty
  // `admin_users`, and an empty roster is an open door: on the hosted game the
  // first signed-in account to call `admin.admins.bootstrapSelf` becomes
  // owner; a self-hosted server falls back to unclaimed. `admins.revoke`
  // already refuses to remove the last admin — this is the same rule for the
  // other way a roster row disappears. Checked FIRST, before the season leave,
  // so a refusal changes nothing. (Two admins deleting themselves at the same
  // instant can still both pass; the window is the length of this function.)
  const roster = await db.select({ userId: adminUsers.userId }).from(adminUsers).limit(2);
  if (roster.length === 1 && roster[0]!.userId === uid) {
    throw new AccountPurgeError(
      "LAST_ADMIN",
      "This account is the only console admin. Grant another account admin access before deleting it."
    );
  }

  // Enrolled in an active season? Leave it first — the one existing path
  // (rollup to lifetime_stats, corp/fleet detach, PlayerLeftSeason event).
  const enrollment = await getActiveEnrollment(db, uid);
  if (enrollment) {
    try {
      await leaveSeason(db, { playerId: enrollment.player.id, ...(input.force ? { force: true } : {}) });
    } catch (err) {
      if (err instanceof SeasonError) {
        if (err.code === "LEADER_MUST_TRANSFER") {
          throw new AccountPurgeError(
            "LEADER_MUST_TRANSFER",
            "You lead a corporation with other members. Transfer leadership (or disband) before deleting your account."
          );
        }
        // NOT_IN_GALAXY: a concurrent leave/season-end won the race — fine.
        if (err.code !== "NOT_IN_GALAXY") throw new AccountPurgeError("SEASON_BLOCKED", err.message);
      } else {
        throw err;
      }
    }
  }

  // Scrub pg FIRST (idempotent — see header). One transaction with the
  // audit row, per the audit-everything rule.
  await db.transaction(async (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
    await tx.delete(playerSessions).where(eq(playerSessions.userId, uid)); // before devices (deviceId FK)
    await tx.delete(devices).where(eq(devices.userId, uid));
    await tx.delete(pushTokens).where(eq(pushTokens.userId, uid));
    await tx.delete(adminUsers).where(eq(adminUsers.userId, uid));
    if (user) {
      await tx
        .update(users)
        .set({
          email: null,
          displayName: DELETED_ACCOUNT_NAME,
          notificationPrefs: {},
          // Live device registrations are DELETED above (push_tokens). The
          // deprecated `fcm_tokens` array is cleared too for as long as the
          // column exists — a scrub is a scrub whichever store a row happens
          // to sit in — and `push_settings` is quiet hours, preference data
          // like `notification_prefs` beside it.
          fcmTokens: [],
          pushSettings: {},
          lastSeenAt: null,
          lastPlatform: null,
          lastAppVersion: null,
          lastIp: null,
          lastGeoCity: null,
          lastGeoRegion: null,
          lastGeoCountry: null,
        })
        .where(eq(users.id, uid));
    }
    // No PII beyond the uid — the before/after diff pattern would leak the email.
    await tx.insert(auditLog).values({
      actorUserId: input.actorUserId,
      action: input.action,
      targetKind: "user",
      targetId: uid,
      after: { scrubbed: !!user, ...(input.auditAfter ?? {}) },
    });
    // Removal is a revocation: any live WS stream this account still holds
    // authenticated once, at connect, and would otherwise keep running
    // against a deleted login (security review A11). Inside the tx so it
    // fires on commit and nowhere else.
    await notifyRevocation(tx, { uid });
  });

  if (!input.authAdmin) {
    throw new AccountPurgeError(
      "AUTH_UNAVAILABLE",
      "Sign-in deletion is unavailable right now. Your data was removed — please retry to finish deleting your login."
    );
  }
  // "Not found" = an earlier attempt already deleted it (or it never existed
  // here) — that's the desired end state, and what makes a retry safe.
  try {
    await input.authAdmin.deleteUser(uid);
  } catch (err) {
    if (authErrorCode(err) !== "auth/user-not-found") {
      throw new AccountPurgeError(
        "AUTH_FAILED",
        "Your data was removed, but deleting your sign-in failed. Please retry — repeating deletion is safe.",
        err
      );
    }
  }

  return { scrubbed: !!user };
}
