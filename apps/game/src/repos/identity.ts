/**
 * Identity repository — account rows + ban lookups over @bbs/db.
 * Port of v1 `auth/bootstrapV1.ts` semantics: creation is idempotent (repeat
 * bootstrap only touches last-seen), and every profile creation writes an
 * audit row in the same transaction.
 */
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { users, bans, auditLog, outboxEvents, players, type Db } from "@bbs/db";
import { renameAvailableAt, validateRename, type HandleRenameConfig } from "@bbs/domain";

export type UserRow = typeof users.$inferSelect;
type PlayerRow = typeof players.$inferSelect;

export async function getUser(db: Db, uid: string): Promise<UserRow | null> {
  const [user] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  return user ?? null;
}

/** Create the account row if new (audited), else just touch lastSeenAt (v1 idempotent path). */
export async function upsertUser(
  db: Db,
  input: { id: string; email: string | null; displayName: string }
): Promise<{ user: UserRow; created: boolean }> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(users)
      .values({ id: input.id, email: input.email, displayName: input.displayName, lastSeenAt: new Date() })
      .onConflictDoNothing({ target: users.id })
      .returning();
    if (inserted[0]) {
      await tx.insert(auditLog).values({
        actorUserId: input.id,
        action: "auth.bootstrap",
        targetKind: "user",
        targetId: input.id,
        after: { displayName: input.displayName },
      });
      return { user: inserted[0], created: true };
    }
    const [user] = await tx.update(users).set({ lastSeenAt: new Date() }).where(eq(users.id, input.id)).returning();
    return { user: user!, created: false };
  });
}

export class RenameError extends Error {
  constructor(
    public readonly code: "DISABLED" | "INVALID" | "PROFANITY" | "UNCHANGED" | "COOLDOWN" | "TAKEN" | "NO_ACCOUNT",
    message: string,
    /** When the cooldown lifts — only set for COOLDOWN. */
    public readonly availableAt: Date | null = null
  ) {
    super(message);
  }
}

/**
 * Rename a captain (gap #35).
 *
 * WHAT IT RENAMES. Both names, in one transaction: `players.handle` on the
 * ACTIVE enrollment — the name every in-game surface actually shows — and
 * `users.display_name`, the account label the old procedure renamed alone.
 * The old behaviour was the whole bug: a player renamed themselves in
 * Settings, nothing they could see changed, because no game screen reads
 * `users.display_name`. A player with no live enrollment renames the account
 * only, and their next `joinSeason` inherits it (joinSeason already defaults
 * the handle to `user.displayName`).
 *
 * WHAT IT DOES NOT RENAME — audited deliberately, not overlooked:
 *   - Denormalized handle columns: `corp_messages.handle`,
 *     `corp_ledger.actor_handle`/`target_handle`, `pooled_ships.donor_handle`,
 *     `bounty_claims.source_handle`, `feedback.handle`,
 *     `season_summaries.top_board`/`category_winners`,
 *     `moderation_reports.snapshot`.
 *   - Handles frozen into `outbox_events.payload` (every feed story ever
 *     written, ~16 writer sites).
 * All of those are HISTORY, and each was denormalized on purpose — the
 * schema comments say so ("so history survives roster churn without a
 * join"), and `moderation_reports.snapshot` is explicitly frozen evidence. A
 * rename that rewrote them would let a captain edit the record of what they
 * did, which is strictly worse than a stale name. The COOLDOWN and the
 * public `CaptainRenamed` story are what keep that seam honest instead.
 *
 * Everything that JOINS `players.handle` live updates instantly and needs no
 * work: leaderboards, corp rosters, the bounty board, public profiles,
 * presence, sector occupants, planet/port owner labels, comms.
 */
export async function renameCaptain(
  db: Db,
  input: {
    userId: string;
    requested: string;
    denylist: string[];
    config: HandleRenameConfig;
    now?: Date;
  }
): Promise<{ user: UserRow; player: PlayerRow | null; from: string; to: string }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, input.userId)).for("update");
    if (!user) throw new RenameError("NO_ACCOUNT", "Bootstrap your profile first");
    const [player] = await tx
      .select()
      .from(players)
      .where(and(eq(players.userId, input.userId), isNull(players.leftAt)))
      .for("update");

    // The name a player is renaming AWAY from is the visible one when they
    // are enrolled, and the account label otherwise.
    const current = player?.handle ?? user.displayName ?? "";
    const validated = validateRename(input.requested, current, input.denylist, input.config);
    if (!validated.ok) throw new RenameError(validated.code, validated.reason);

    const availableAt = renameAvailableAt(user.displayNameChangedAt, input.config);
    if (availableAt && availableAt > now) {
      const hours = Math.ceil((availableAt.getTime() - now.getTime()) / 3_600_000);
      throw new RenameError("COOLDOWN", `You can change your name again in ${hours}h.`, availableAt);
    }

    const [updatedUser] = await tx
      .update(users)
      .set({ displayName: validated.handle, displayNameChangedAt: now })
      .where(eq(users.id, user.id))
      .returning();

    let updatedPlayer: PlayerRow | null = null;
    if (player) {
      // `players_handle_active` — unique on (galaxy_id, lower(handle)) among
      // live enrollments — is the last word on collisions; 23505 is the
      // expected conflict path, exactly as it is on joinSeason.
      const [row] = await tx
        .update(players)
        .set({ handle: validated.handle })
        .where(eq(players.id, player.id))
        .returning();
      updatedPlayer = row!;
      if (input.config.announce) {
        await tx.insert(outboxEvents).values({
          galaxyId: player.galaxyId,
          // playerId null = PUBLIC lane (the one visibility rule).
          eventType: "CaptainRenamed",
          payload: { playerId: player.id, from: current, to: validated.handle },
        });
      }
    }
    return { user: updatedUser!, player: updatedPlayer, from: current, to: validated.handle };
  });
}

export type BanRow = typeof bans.$inferSelect;

/** Live account-scope ban (unrevoked, unexpired). IP/device scopes join in with session intel. */
export async function findActiveAccountBan(db: Db, uid: string): Promise<BanRow | null> {
  const [ban] = await db
    .select()
    .from(bans)
    .where(
      and(
        eq(bans.scope, "account"),
        eq(bans.value, uid),
        isNull(bans.revokedAt),
        or(isNull(bans.expiresAt), gt(bans.expiresAt, new Date()))
      )
    )
    .limit(1);
  return ban ?? null;
}
