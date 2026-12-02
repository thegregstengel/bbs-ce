/**
 * Progression brags — the public feed stories v1 posted for goal-tier claims,
 * streak milestones and bounty collection, and v2 shipped silent (gap #25).
 *
 * The one thing that needs care here is VOLUME. Goal progress accrues while
 * you play but is CLAIMED in a burst: a captain who ignores the goals tab for
 * a week comes back and taps ten Claim buttons in twenty seconds. v1 posted
 * all ten, which is how a celebration turns into a wall. So the emit sites
 * come through this coalescing gate:
 *
 *   - A capstone always posts. Gold is the end of a ladder, it mints the
 *     season insignia, and there are only a handful per season — it is the
 *     story, and it must never be swallowed because a Bronze went out first.
 *   - Everything else posts at most once per BRAG_COOLDOWN_MS per player per
 *     story type. The first claim of a burst is the one the galaxy reads;
 *     the other nine are silent, not queued. Nothing is lost that the
 *     player's own goals screen doesn't already show them.
 *
 * The window is checked inside the caller's transaction against the outbox
 * itself — no new state, no new column, and it is the same predicate the
 * announcements repo uses to count posts per cycle.
 */
import { and, eq, gte, sql as dsql } from "drizzle-orm";
import { outboxEvents, type Db } from "@bbs/db";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * 15 minutes. Long enough to swallow a claim-everything session, short enough
 * that two genuinely separate play sessions both get their moment.
 */
export const BRAG_COOLDOWN_MS = 15 * 60_000;

/**
 * Has this player already had a public story of this type inside the window?
 *
 * The author rides in the payload (`playerId`), not in the row's own
 * `player_id` column — these are PUBLIC lane rows, so that column is NULL by
 * the visibility rule. Same shape the announcement cycle counter reads.
 */
export async function bragPostedRecently(
  tx: Tx | Db,
  input: { galaxyId: string; playerId: string; eventType: string; now: Date; withinMs?: number }
): Promise<boolean> {
  const since = new Date(input.now.getTime() - (input.withinMs ?? BRAG_COOLDOWN_MS));
  const [row] = await tx
    .select({ n: dsql<number>`count(*)::int` })
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.galaxyId, input.galaxyId),
        eq(outboxEvents.eventType, input.eventType),
        gte(outboxEvents.createdAt, since),
        dsql`${outboxEvents.payload} ->> 'playerId' = ${input.playerId}`
      )
    );
  return (row?.n ?? 0) > 0;
}

/**
 * Write one public brag unless the window says otherwise. Returns whether it
 * posted, so callers can assert the coalescing rather than infer it.
 *
 * `playerId` on the ROW stays null — that is the public-lane rule — and the
 * payload deliberately carries NO `corpId`: that key confines an event to the
 * corp lane in live.ts, which would hide a galaxy-wide brag from the galaxy.
 */
export async function postBrag(
  tx: Tx,
  input: {
    galaxyId: string;
    playerId: string;
    eventType: string;
    payload: Record<string, unknown>;
    now: Date;
    /** Capstones (a Gold tier) skip the window entirely. */
    always?: boolean;
    withinMs?: number;
  }
): Promise<boolean> {
  if (!input.always) {
    const recent = await bragPostedRecently(tx, {
      galaxyId: input.galaxyId,
      playerId: input.playerId,
      eventType: input.eventType,
      now: input.now,
      ...(input.withinMs === undefined ? {} : { withinMs: input.withinMs }),
    });
    if (recent) return false;
  }
  await tx.insert(outboxEvents).values({
    galaxyId: input.galaxyId,
    playerId: null, // public galaxy lane
    eventType: input.eventType,
    payload: { ...input.payload, playerId: input.playerId },
    createdAt: input.now,
  });
  return true;
}
