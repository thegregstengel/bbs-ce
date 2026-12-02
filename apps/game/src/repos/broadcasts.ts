/**
 * Admin broadcasts — the interrupt channel.
 *
 * v1's dashboard could push an in-app notice that players saw as a toast or
 * a blocking modal. The client half of that survived the port intact
 * (mobile's NotificationContext + NotificationModal); the server half never
 * arrived, so for the whole 2.0 line an operator's only channels were the
 * feed (quiet) and mail (Settings). This is the channel that interrupts.
 *
 * Two rules carry the design:
 *
 *   1. **A broadcast is one row per GALAXY, never per player.** Mail fans
 *      out per recipient because read state is per recipient; a broadcast's
 *      per-player state is one acknowledgement, which lives in its own thin
 *      table. Sending to a 500-captain galaxy is one insert.
 *   2. **Live-ness is computed, never a flag.** A notice is deliverable
 *      while it is un-revoked and un-expired; there is no job that flips a
 *      column and can therefore fail to run.
 *
 * Delivery is the existing 60s client poll (NotificationContext), not the WS
 * stream: a captain who logs in after the send must still get the notice
 * during its window, and a live-only event reaches exactly the sockets that
 * happened to be open at send time.
 */
import { and, desc, eq, gt, isNull, or, sql as dsql } from "drizzle-orm";
import { adminBroadcasts, adminBroadcastDismissals, type Db } from "@bbs/db";
import type { BroadcastPriority, BroadcastStyle, PlayerBroadcast } from "@bbs/contracts";

export interface BroadcastRow {
  id: string;
  galaxyId: string;
  title: string;
  message: string;
  style: BroadcastStyle;
  priority: BroadcastPriority;
  url: string | null;
  urlLabel: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdBy: string;
  createdAt: Date;
}

/** Un-revoked and either evergreen or not yet expired, as of `now`. */
function liveConditions(now: Date) {
  return [isNull(adminBroadcasts.revokedAt), or(isNull(adminBroadcasts.expiresAt), gt(adminBroadcasts.expiresAt, now))];
}

export function toPlayerBroadcast(row: BroadcastRow): PlayerBroadcast {
  return {
    id: row.id,
    galaxyId: row.galaxyId,
    title: row.title,
    message: row.message,
    style: row.style,
    priority: row.priority,
    source: "admin",
    url: row.url,
    urlLabel: row.urlLabel,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}

/**
 * Everything this account should be interrupted by in this galaxy right now:
 * live, and not already acknowledged. Critical first, then newest — the same
 * order the client's modal queue sorts by, so the first modal a captain sees
 * is the most urgent whichever end does the sorting.
 */
export async function listActiveBroadcasts(
  db: Db,
  input: { galaxyId: string; userId: string; now?: Date; limit?: number }
): Promise<PlayerBroadcast[]> {
  const now = input.now ?? new Date();
  const rows = await db
    .select({
      id: adminBroadcasts.id,
      galaxyId: adminBroadcasts.galaxyId,
      title: adminBroadcasts.title,
      message: adminBroadcasts.message,
      style: adminBroadcasts.style,
      priority: adminBroadcasts.priority,
      url: adminBroadcasts.url,
      urlLabel: adminBroadcasts.urlLabel,
      expiresAt: adminBroadcasts.expiresAt,
      revokedAt: adminBroadcasts.revokedAt,
      createdBy: adminBroadcasts.createdBy,
      createdAt: adminBroadcasts.createdAt,
    })
    .from(adminBroadcasts)
    .where(
      and(
        eq(adminBroadcasts.galaxyId, input.galaxyId),
        ...liveConditions(now),
        // Acknowledged notices never come back — that is what dismissal MEANS
        // for a modal, and it is what stops a toast re-toasting on every poll
        // for a client that restarted and lost its in-memory shown-ids set.
        dsql`not exists (
          select 1 from ${adminBroadcastDismissals}
          where ${adminBroadcastDismissals.broadcastId} = ${adminBroadcasts.id}
            and ${adminBroadcastDismissals.userId} = ${input.userId}
        )`
      )
    )
    .orderBy(
      dsql`case ${adminBroadcasts.priority} when 'critical' then 0 when 'warning' then 1 else 2 end`,
      desc(adminBroadcasts.createdAt)
    )
    .limit(input.limit ?? 20);
  return rows.map((r: (typeof rows)[number]) => toPlayerBroadcast(r as BroadcastRow));
}

export class BroadcastError extends Error {
  constructor(
    public readonly code: "NO_SUCH_BROADCAST",
    message: string
  ) {
    super(message);
    this.name = "BroadcastError";
  }
}

/**
 * Acknowledge one notice for one account. Idempotent by the unique index —
 * a double tap (or a toast dismissed while its poll is in flight) resolves
 * in the DB rather than in a read-modify-write.
 */
export async function dismissBroadcast(db: Db, input: { broadcastId: string; userId: string }): Promise<void> {
  const [row] = await db
    .select({ id: adminBroadcasts.id })
    .from(adminBroadcasts)
    .where(eq(adminBroadcasts.id, input.broadcastId))
    .limit(1);
  if (!row) throw new BroadcastError("NO_SUCH_BROADCAST", "No such broadcast");
  await db
    .insert(adminBroadcastDismissals)
    .values({ broadcastId: input.broadcastId, userId: input.userId })
    .onConflictDoNothing();
}
