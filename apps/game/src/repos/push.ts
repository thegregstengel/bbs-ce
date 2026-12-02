/**
 * Push token + settings repo (gap inventory #42/#43) — the REGISTRATION side.
 *
 * The sending side is `@bbs/jobs/push` (an outbox sink on the worker); this
 * is only the part the client talks to: hand us a token, take it back, tell
 * us when not to wake you.
 *
 * Supersedes the `users.fcm_tokens` jsonb array, which could not answer
 * "which platform is this token" (Android and web want different FCM message
 * shapes) or "is this token still alive", both of which the sender needs.
 *
 * That column is left in place, unread and unwritten, pending a verified
 * drop — see "Retiring users.fcm_tokens" in
 * docs/runbooks/push-notifications-2026-08-05.md. Everything says it is empty;
 * "everything says" is not a `select count(*)`, and being wrong would silently
 * unreach every installed device.
 */
import { and, desc, eq, isNull } from "drizzle-orm";
import { pushTokens, users, type Db } from "@bbs/db";
import { DEFAULT_PUSH_SETTINGS, normalizePushSettings, normalizePushPlatform, type PushSettings } from "@bbs/domain";

/**
 * Devices per account. v1 capped `fcmTokens` at 5 and we keep the number:
 * a phone, a tablet, a couple of browsers, one spare. Beyond that the OLDEST
 * registration is evicted, because the newest is the one the player is
 * holding.
 */
export const PUSH_TOKEN_CAP = 5;

export interface RegisterPushInput {
  userId: string;
  token: string;
  platform?: string | undefined;
  appVersion?: string | undefined;
}

/**
 * Register (or re-register) one device.
 *
 * Idempotent on the token, and it MOVES a token between accounts rather than
 * duplicating it: FCM registrations are globally unique, so a phone handed to
 * a second player must stop receiving the first player's alerts. That is why
 * the unique index is on `token` alone and the conflict target is `token`,
 * not `(user_id, token)`.
 */
export async function registerPushToken(db: Db, input: RegisterPushInput): Promise<{ count: number }> {
  const now = new Date();
  await db
    .insert(pushTokens)
    .values({
      userId: input.userId,
      token: input.token,
      platform: normalizePushPlatform(input.platform),
      appVersion: input.appVersion ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: pushTokens.token,
      set: {
        userId: input.userId,
        platform: normalizePushPlatform(input.platform),
        appVersion: input.appVersion ?? null,
        updatedAt: now,
        // A re-register is the device telling us it is alive. Un-park it and
        // clear the strikes: whatever went wrong before, it is here now.
        failureCount: 0,
        disabledAt: null,
        disabledReason: null,
      },
    });

  // Evict beyond the cap, oldest registration first.
  const rows = await db
    .select({ id: pushTokens.id })
    .from(pushTokens)
    .where(eq(pushTokens.userId, input.userId))
    .orderBy(desc(pushTokens.updatedAt));
  if (rows.length > PUSH_TOKEN_CAP) {
    const doomed = rows.slice(PUSH_TOKEN_CAP).map((r: (typeof rows)[number]) => r.id);
    for (const id of doomed) await db.delete(pushTokens).where(eq(pushTokens.id, id));
  }
  return { count: Math.min(rows.length, PUSH_TOKEN_CAP) };
}

/** Take a token back (sign-out, permission revoked, Settings toggle off). */
export async function unregisterPushToken(db: Db, input: { userId: string; token: string }): Promise<void> {
  await db.delete(pushTokens).where(and(eq(pushTokens.userId, input.userId), eq(pushTokens.token, input.token)));
}

/** Every live registration for an account — the sender's addressing list. */
export async function listPushTokens(db: Db, userId: string) {
  return db
    .select()
    .from(pushTokens)
    .where(and(eq(pushTokens.userId, userId), isNull(pushTokens.disabledAt)))
    .orderBy(desc(pushTokens.updatedAt));
}

export async function getPushSettings(db: Db, userId: string): Promise<PushSettings> {
  const [row] = await db.select({ pushSettings: users.pushSettings }).from(users).where(eq(users.id, userId)).limit(1);
  if (!row) return { quietHours: { ...DEFAULT_PUSH_SETTINGS.quietHours } };
  return normalizePushSettings(row.pushSettings);
}

/** Normalized on the way in, so a bad client can never store a 25-hour window. */
export async function setPushSettings(db: Db, userId: string, raw: unknown): Promise<PushSettings> {
  const settings = normalizePushSettings(raw);
  await db.update(users).set({ pushSettings: settings }).where(eq(users.id, userId));
  return settings;
}
