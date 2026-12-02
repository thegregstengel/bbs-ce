/**
 * Feed router — the player-write half of the galaxy feed.
 *
 * Reading the feed stays where it was (`screens.feed` hydrate + `live.events`
 * tail). This router owns the two things a PLAYER can do TO the feed: buy an
 * announcement, and report someone else's.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router } from "@bbs/contracts";
import { FEED_REACTION_TYPES } from "@bbs/domain";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { AnnouncementError, reportPlayerAnnouncement } from "../repos/announcements.js";
import { FeedReactionError, toggleFeedReaction } from "../repos/feedReactions.js";
import { notifyFeedReaction } from "../live.js";

const ANNOUNCEMENT_ERROR_CODES: Record<AnnouncementError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  DISABLED: "PRECONDITION_FAILED",
  BAD_BODY: "BAD_REQUEST",
  BELOW_LEVEL: "PRECONDITION_FAILED",
  ON_COOLDOWN: "CONFLICT",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  NO_SUCH_ANNOUNCEMENT: "NOT_FOUND",
  ALREADY_REPORTED: "CONFLICT",
  OWN_POST: "BAD_REQUEST",
  REPORT_COOLDOWN: "CONFLICT",
};

const REACTION_ERROR_CODES: Record<FeedReactionError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_EVENT: "NOT_FOUND",
  BAD_REACTION: "BAD_REQUEST",
};

function rethrow(err: unknown): never {
  if (err instanceof FeedReactionError) {
    throw new TRPCError({
      code: REACTION_ERROR_CODES[err.code],
      message: err.message,
      cause: Object.assign(new Error(err.message), { gameCode: err.code }),
    });
  }
  if (err instanceof AnnouncementError) {
    // `cause.gameCode` rides into error.data (contracts errorFormatter) so
    // the composer can tell "on cooldown" from "too poor" without string
    // sniffing — each one is a different disabled state, not a toast.
    throw new TRPCError({
      code: ANNOUNCEMENT_ERROR_CODES[err.code],
      message: err.message,
      cause: Object.assign(new Error(err.message), { gameCode: err.code }),
    });
  }
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string) {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/**
 * The three configs the gate needs, loaded together. `cycleLengthHours` comes
 * from `turn_costs` — the ONE authority for how long a cycle is — so the
 * once-per-cycle rule tracks the season's clock instead of mirroring it.
 */

export const feedRouter = router({
  // `announcementStatus` / `postAnnouncement` RETIRED 2026-09-30 (comms-hub
  // v0.3 leg 4): paid announcements became free Galaxy posts — `chat.post`.
  // `reportAnnouncement` stays for the PlayerAnnouncement rows still inside
  // feed retention.

  /**
   * Toggle one of the five reactions on a feed story (meta-social §4).
   *
   * The mutation answers with the WHOLE post-toggle truth for that item —
   * every count plus the caller's own set — so the client patches one item
   * instead of refetching the page, and a lost response is recoverable by a
   * plain re-read rather than by guessing which way the tap went.
   *
   * The galaxy learns about it over the live tail (notifyFeedReaction), which
   * is fired AFTER the transaction commits: a pg_notify inside the tx would
   * announce counts a rollback could still take back.
   */
  toggleReaction: playerProcedure
    .input(
      z.object({
        eventId: z.number().int().positive(),
        reactionType: z.enum(FEED_REACTION_TYPES),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await toggleFeedReaction(ctx.db, {
          player,
          eventId: input.eventId,
          reactionType: input.reactionType,
        });
        // Best-effort: a failed NOTIFY costs other players a stale count until
        // their next hydrate. It must never fail the toggle that committed.
        await notifyFeedReaction(ctx.db, {
          galaxyId: result.galaxyId,
          eventId: result.eventId,
          actorPlayerId: player.id,
          reactions: result.reactions,
        }).catch(() => {});
        return {
          eventId: result.eventId,
          toggled: result.toggled,
          reactions: result.reactions,
          myReactions: result.myReactions,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Report a player announcement to the moderation queue (console review). */
  reportAnnouncement: playerProcedure
    .input(z.object({ eventId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await reportPlayerAnnouncement(ctx.db, {
          playerId: player.id,
          eventId: input.eventId,
          reason: input.reason,
        });
      } catch (err) {
        rethrow(err);
      }
    }),
});
