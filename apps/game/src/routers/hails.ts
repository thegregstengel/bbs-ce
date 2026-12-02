/**
 * Hails (comms-hub v0.3 §2). Invariant 6 (meta-social spec §7, rewritten):
 * NO procedure accepts a target player + free text — `start` takes a
 * player and no text, `send` takes a thread the caller participates in.
 * `no-dm-shape.integration.test.ts` walks the router to keep it that way.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router } from "@bbs/contracts";
import { CAPTAIN_SEARCH_MAX_LENGTH, GALAXY_POST_HARD_MAX_LENGTH } from "@bbs/domain";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { getMetaSocialConfig, getSeasonChatConfig } from "../repos/config.js";
import {
  HailError,
  blockCaptain,
  hailThread,
  listBlocks,
  listHails,
  markHailRead,
  searchCaptains,
  sendHail,
  startHail,
  unblockCaptain,
} from "../repos/hails.js";
import { activeSilence, reportMessage } from "../repos/moderation.js";
import { rethrowModeration } from "./moderation.js";

/** Payload bound for captain search — far past any handle; refuses garbage only. */
const SEARCH_QUERY_HARD_MAX = 256;

const HAIL_ERROR_CODES: Record<HailError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  CHAT_DISABLED: "PRECONDITION_FAILED",
  BELOW_LEVEL: "PRECONDITION_FAILED",
  NO_SUCH_PLAYER: "NOT_FOUND",
  SELF: "BAD_REQUEST",
  BLOCKED: "FORBIDDEN",
  NO_SUCH_HAIL: "NOT_FOUND",
  BAD_BODY: "BAD_REQUEST",
  SILENCED: "FORBIDDEN",
  CHAT_RATE_LIMITED: "CONFLICT",
};

function rethrow(err: unknown): never {
  if (err instanceof HailError) {
    throw new TRPCError({
      code: HAIL_ERROR_CODES[err.code],
      message: err.message,
      cause: Object.assign(new Error(err.message), { gameCode: err.code, ...(err.details ? { details: err.details } : {}) }),
    });
  }
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string) {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const hailsRouter = router({
  /** My threads + the switch, so the Hails chip and its empty state tell the truth. */
  list: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const config = await getSeasonChatConfig(ctx.db, player.galaxyId);
    const silence = await activeSilence(ctx.db, player.id);
    return { threads: await listHails(ctx.db, player.id), enabled: config.enabled.hails, minLevel: config.minLevelToPost, maxLength: config.maxLength.hails, silencedUntil: silence?.until.toISOString() ?? null };
  }),

  /** Create-or-find the thread with a captain. A player id and NOTHING else (invariant 6). */
  start: playerProcedure
    .input(z.object({ playerId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await startHail(ctx.db, { playerId: player.id, targetPlayerId: input.playerId, config: await getSeasonChatConfig(ctx.db, player.galaxyId) });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Thread-scoped send. The zod cap is the DB CHECK; the config may only tighten. */
  send: playerProcedure
    .input(z.object({ hailId: z.number().int().positive(), body: z.string().min(1).max(GALAXY_POST_HARD_MAX_LENGTH) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const meta = await getMetaSocialConfig(ctx.db, player.galaxyId);
        return await sendHail(ctx.db, { playerId: player.id, hailId: input.hailId, body: input.body, denylist: meta.profanityDenylist, config: await getSeasonChatConfig(ctx.db, player.galaxyId, meta) });
      } catch (err) {
        rethrow(err);
      }
    }),

  thread: playerProcedure
    .input(z.object({ hailId: z.number().int().positive(), limit: z.number().int().positive().max(100).optional(), before: z.number().int().positive().optional() }))
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await hailThread(ctx.db, {
          playerId: player.id,
          hailId: input.hailId,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.before !== undefined ? { before: input.before } : {}),
        });
      } catch (err) {
        rethrow(err);
      }
    }),

  markRead: playerProcedure
    .input(z.object({ hailId: z.number().int().positive(), lastSeenId: z.number().int().nonnegative() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        await markHailRead(ctx.db, { playerId: player.id, hailId: input.hailId, lastSeenId: input.lastSeenId });
        return { ok: true as const };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Handle-prefix search in my galaxy — handle + insignia only, never online state. */
  search: playerProcedure
    // #496: every Play build since 2.6.0 searches on each keystroke with no
    // input cap (it only skips < 2 trimmed chars), so a hard .max(24) turned
    // typing/pasting a long string into a 400 per keystroke and drained the
    // player's rate-limit bucket. Over-long queries now answer "no captain"
    // (no handle is that long, so that IS the answer); only absurd payloads
    // are refused, with a message that says why.
    .input(
      z.object({
        q: z
          .string()
          .trim()
          .min(2, "Type at least 2 characters to search")
          .max(SEARCH_QUERY_HARD_MAX, "Search text is too long"),
      })
    )
    .query(async ({ ctx, input }) => {
      if (input.q.length > CAPTAIN_SEARCH_MAX_LENGTH) return [];
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      return await searchCaptains(ctx.db, { playerId: player.id, galaxyId: player.galaxyId, q: input.q });
    }),

  block: playerProcedure
    .input(z.object({ playerId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        await blockCaptain(ctx.db, { playerId: player.id, blockedPlayerId: input.playerId, galaxyId: player.galaxyId });
        return { ok: true as const };
      } catch (err) {
        rethrow(err);
      }
    }),

  unblock: playerProcedure
    .input(z.object({ playerId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      await unblockCaptain(ctx.db, { playerId: player.id, blockedPlayerId: input.playerId });
      return { ok: true as const };
    }),

  /** Report a hail message (participants only). Same queue, same threshold. */
  report: playerProcedure
    .input(z.object({ messageId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getSeasonChatConfig(ctx.db, player.galaxyId);
        return await reportMessage(ctx.db, { playerId: player.id, kind: "hail_message", messageId: input.messageId, reason: input.reason, config });
      } catch (err) {
        rethrowModeration(err);
      }
    }),

  blocks: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    return await listBlocks(ctx.db, player.id);
  }),
});
