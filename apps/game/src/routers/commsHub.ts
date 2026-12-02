/**
 * Comms hub — read watermarks + unread counts (comms-hub proposal v0.3
 * §1.3, leg 2). The pages themselves still come from `screens.feed` and
 * `corps.messages`; this router only answers "what have I not seen".
 *
 * Unread rules (the badge contract):
 * - galaxy: the player's OWN private-lane story rows newer than the
 *   watermark. World events never count — a busy galaxy is not a to-do list.
 * - corp: corp_messages in the player's corp newer than the watermark,
 *   excluding their own. No corp → 0.
 * - hails: the sum of per-thread unread (hail read markers, not the watermark).
 * Counts are bounded (COUNT_CAP + 1 → the client shows "99+").
 */
import { z } from "zod";
import { and, eq, gt, inArray, ne, sql as dsql } from "drizzle-orm";
import { commsReads, corpMessages, outboxEvents, type Db } from "@bbs/db";
import type { SubqueryWithSelection } from "drizzle-orm/pg-core";
import { router } from "@bbs/contracts";
import { COMMS_CHANNELS, FEED_EVENT_TYPES, type CommsChannel } from "@bbs/domain";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { markMentionsSeen, unseenMentionCount } from "../repos/chat.js";
import { unreadHailCount } from "../repos/hails.js";
import { TRPCError } from "@trpc/server";

export const COMMS_UNREAD_CAP = 99;

const watermarkOutput = z.object({ galaxy: z.number(), corp: z.number(), hails: z.number() });
/** Counts per channel + the watermarks they were counted against (the client dots rows above them). */
const unreadOutput = watermarkOutput.extend({
  lastSeen: watermarkOutput,
  /** Unseen @mentions (v0.3 §1.2) — badge the Galaxy chip beside your dispatches. */
  mentions: z.number(),
});

async function watermarks(db: Db, playerId: string): Promise<Record<CommsChannel, number>> {
  const rows = await db.select().from(commsReads).where(eq(commsReads.playerId, playerId));
  const out: Record<CommsChannel, number> = { galaxy: 0, corp: 0, hails: 0 };
  for (const r of rows) out[r.channel as CommsChannel] = r.lastSeenId;
  return out;
}

/** count(*) over a LIMITed id subquery — bounded work however deep the backlog. */
async function boundedCount(db: Db, sub: SubqueryWithSelection<{ id: number }, string>): Promise<number> {
  const [row] = await db.select({ n: dsql<number>`count(*)::int` }).from(sub);
  return row?.n ?? 0;
}

export const commsRouter = router({
  /** The Galaxy channel is on screen: every unseen mention is seen. */
  markMentionsSeen: playerProcedure.output(z.object({ ok: z.literal(true) })).mutation(async ({ ctx }) => {
    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Join a season first" });
    await markMentionsSeen(ctx.db, enrollment.player.id);
    return { ok: true as const };
  }),

  unread: playerProcedure.output(unreadOutput).query(async ({ ctx }) => {
    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) return { galaxy: 0, corp: 0, hails: 0, mentions: 0, lastSeen: { galaxy: 0, corp: 0, hails: 0 } };
    const { id: playerId, galaxyId, corpId } = enrollment.player;
    const wm = await watermarks(ctx.db, playerId);
    const galaxy = await boundedCount(
      ctx.db,
      ctx.db
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.galaxyId, galaxyId),
            eq(outboxEvents.playerId, playerId),
            gt(outboxEvents.id, wm.galaxy),
            inArray(outboxEvents.eventType, [...FEED_EVENT_TYPES])
          )
        )
        .limit(COMMS_UNREAD_CAP + 1)
        .as("unread")
    );
    const corp = corpId
      ? await boundedCount(
          ctx.db,
          ctx.db
            .select({ id: corpMessages.id })
            .from(corpMessages)
            .where(and(eq(corpMessages.corpId, corpId), gt(corpMessages.id, wm.corp), ne(corpMessages.playerId, playerId)))
            .limit(COMMS_UNREAD_CAP + 1)
            .as("unread")
        )
      : 0;
    const [mentions, hails] = await Promise.all([unseenMentionCount(ctx.db, playerId, COMMS_UNREAD_CAP), unreadHailCount(ctx.db, playerId, COMMS_UNREAD_CAP)]);
    return { galaxy, corp, hails, mentions, lastSeen: wm };
  }),

  /**
   * "I have seen up to this id." Monotonic: the stored watermark only moves
   * forward, so a stale tab that reports an older id can never un-read rows.
   */
  markRead: playerProcedure
    .input(z.object({ channel: z.enum(COMMS_CHANNELS), lastSeenId: z.number().int().nonnegative() }))
    .output(z.object({ channel: z.enum(COMMS_CHANNELS), lastSeenId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Join a season first" });
      const playerId = enrollment.player.id;
      const [row] = await ctx.db
        .insert(commsReads)
        .values({ playerId, channel: input.channel, lastSeenId: input.lastSeenId })
        .onConflictDoUpdate({
          target: [commsReads.playerId, commsReads.channel],
          set: { lastSeenId: dsql`greatest(${commsReads.lastSeenId}, ${input.lastSeenId})`, updatedAt: new Date() },
        })
        .returning({ lastSeenId: commsReads.lastSeenId });
      return { channel: input.channel, lastSeenId: row?.lastSeenId ?? input.lastSeenId };
    }),
});
