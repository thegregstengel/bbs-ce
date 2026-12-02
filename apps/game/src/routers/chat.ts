/** Galaxy posts (comms-hub v0.3 §3): post + page the Comms → Galaxy channel. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router } from "@bbs/contracts";
import { GALAXY_POST_HARD_MAX_LENGTH } from "@bbs/domain";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { getMetaSocialConfig, getSeasonChatConfig } from "../repos/config.js";
import { ChatError, listGalaxyMessages, postGalaxyMessage, postingRules } from "../repos/chat.js";
import { activeSilence, reportMessage } from "../repos/moderation.js";
import { rethrowModeration } from "./moderation.js";

const CHAT_ERROR_CODES: Record<ChatError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  CHAT_DISABLED: "PRECONDITION_FAILED",
  BAD_BODY: "BAD_REQUEST",
  BELOW_LEVEL: "PRECONDITION_FAILED",
  SILENCED: "FORBIDDEN",
  CHAT_RATE_LIMITED: "CONFLICT",
  CHAT_FLOOD: "CONFLICT",
  TOO_MANY_MENTIONS: "BAD_REQUEST",
};

export function rethrowChat(err: unknown): never {
  if (err instanceof ChatError) {
    throw new TRPCError({
      code: CHAT_ERROR_CODES[err.code],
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

export const chatRouter = router({
  /** Free, level-gated, ONE spam gate, mentions resolved server-side. The zod cap is the DB CHECK. */
  post: playerProcedure
    .input(z.object({ body: z.string().min(1).max(GALAXY_POST_HARD_MAX_LENGTH) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const meta = await getMetaSocialConfig(ctx.db, player.galaxyId);
        return await postGalaxyMessage(ctx.db, { playerId: player.id, body: input.body, denylist: meta.profanityDenylist, config: await getSeasonChatConfig(ctx.db, player.galaxyId, meta) });
      } catch (err) {
        rethrowChat(err);
      }
    }),

  /** Newest first; `before` pages older. Carries the composer's rules. */
  list: playerProcedure
    .input(z.object({ limit: z.number().int().positive().max(100).optional(), before: z.number().int().positive().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const config = await getSeasonChatConfig(ctx.db, player.galaxyId);
      const page = await listGalaxyMessages(ctx.db, {
        galaxyId: player.galaxyId,
        viewerPlayerId: player.id,
        ...(input?.limit !== undefined ? { limit: input.limit } : {}),
        ...(input?.before !== undefined ? { before: input.before } : {}),
      });
      return { ...page, posting: postingRules(config, player, (await activeSilence(ctx.db, player.id))?.until ?? null) };
    }),

  /** Report a Galaxy post (v0.3 §5 S6/S7): same queue as corp chat; the threshold auto-hides. */
  report: playerProcedure
    .input(z.object({ messageId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getSeasonChatConfig(ctx.db, player.galaxyId);
        return await reportMessage(ctx.db, { playerId: player.id, kind: "galaxy_message", messageId: input.messageId, reason: input.reason, config });
      } catch (err) {
        rethrowModeration(err);
      }
    }),
});
