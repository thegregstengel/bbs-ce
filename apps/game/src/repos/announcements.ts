/**
 * Player feed announcements — the paid, gated, moderated way a captain buys
 * the galaxy's ear. v1 had this surface; 2.0 shipped the RENDER half (the
 * feed's `player_announcement` item type and its Players filter) with no
 * backend behind it. This is the backend.
 *
 * There is deliberately NO new table. An announcement IS an `outbox_events`
 * row (`PlayerAnnouncement`, playerId NULL = the public galaxy lane), which
 * means the existing feed hydrate, the WS tail, the console's feed list and
 * `admin.feed.delete` all read and act on it with no change at all. The
 * report path keys off that same row id — which is exactly the id the client
 * already carries as the feed item's `id`.
 *
 * Costs live on `meta_social.announcements` and are read through
 * `playerAnnouncementConfig()`, so a LIVE galaxy whose stored config predates
 * the block gets the shipped defaults with no console paste.
 */
import { and, desc, eq, sql as dsql } from "drizzle-orm";
import { moderationReports, outboxEvents, players, type Db } from "@bbs/db";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class AnnouncementError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "DISABLED"
      | "BAD_BODY"
      | "BELOW_LEVEL"
      | "ON_COOLDOWN"
      | "INSUFFICIENT_CREDITS"
      | "NO_SUCH_ANNOUNCEMENT"
      | "ALREADY_REPORTED"
      | "OWN_POST"
      | "REPORT_COOLDOWN",
    message: string
  ) {
    super(message);
    this.name = "AnnouncementError";
  }
}

/** One report per minute per reporter — the corp-chat report path's number. */
const REPORT_COOLDOWN_MS = 60_000;

// Posting RETIRED 2026-09-30 (comms-hub v0.3 leg 4) — see repos/chat.ts.

/**
 * Report an announcement to the moderation queue. Same table, same frozen
 * evidence and same console queue as corp-chat reports — only `kind` and the
 * subject id differ. The snapshot is the point: an admin delete removes the
 * outbox row, and the report must still name the author for a ban decision.
 */
export async function reportPlayerAnnouncement(
  db: Db,
  input: { playerId: string; eventId: number; reason: string; now?: Date }
): Promise<{ reportId: number; reportCount: number }> {
  const now = input.now ?? new Date();
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) {
    throw new AnnouncementError("BAD_BODY", "Reports need a reason (up to 500 characters)");
  }
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new AnnouncementError("NOT_IN_GALAXY", "Not in an active season");

    const [event] = await tx
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.id, input.eventId),
          eq(outboxEvents.galaxyId, player.galaxyId),
          eq(outboxEvents.eventType, "PlayerAnnouncement")
        )
      )
      .limit(1);
    if (!event) throw new AnnouncementError("NO_SUCH_ANNOUNCEMENT", "No such announcement in this galaxy");

    const payload = (event.payload ?? {}) as { playerId?: string; handle?: string; body?: string };
    if (payload.playerId === player.id) {
      throw new AnnouncementError("OWN_POST", "You cannot report your own announcement");
    }

    const [mine] = await tx
      .select({ id: moderationReports.id, createdAt: moderationReports.createdAt })
      .from(moderationReports)
      .where(
        and(eq(moderationReports.outboxEventId, input.eventId), eq(moderationReports.reporterPlayerId, player.id))
      )
      .limit(1);
    if (mine) throw new AnnouncementError("ALREADY_REPORTED", "You already reported this announcement");

    const [lastReport] = await tx
      .select({ createdAt: moderationReports.createdAt })
      .from(moderationReports)
      .where(eq(moderationReports.reporterPlayerId, player.id))
      .orderBy(desc(moderationReports.id))
      .limit(1);
    if (lastReport && now.getTime() - lastReport.createdAt.getTime() < REPORT_COOLDOWN_MS) {
      throw new AnnouncementError("REPORT_COOLDOWN", "You just filed a report — give it a minute");
    }

    const [row] = await tx
      .insert(moderationReports)
      .values({
        galaxyId: player.galaxyId,
        reporterPlayerId: player.id,
        kind: "player_announcement",
        outboxEventId: input.eventId,
        // Frozen evidence — an admin delete removes the post, never the case.
        snapshot: {
          handle: payload.handle ?? null,
          playerId: payload.playerId ?? null,
          body: payload.body ?? null,
          at: event.createdAt.toISOString(),
        },
        reason,
        createdAt: now,
      })
      .returning();

    const [count] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(moderationReports)
      .where(eq(moderationReports.outboxEventId, input.eventId));

    return { reportId: row!.id, reportCount: count?.n ?? 1 };
  });
}
