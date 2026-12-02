/** Events router — list (lazy enroll), claim, consumable activation. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getFactionConfig, getProgressionConfig, getXpMultiplier, ConfigError } from "../repos/config.js";
import { EventError, activateEventItem, claimEvent, listEvents, setEquippedItem } from "../repos/events.js";

const EVENT_ERROR_CODES: Record<EventError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_EVENT: "NOT_FOUND",
  NOT_COMPLETED: "PRECONDITION_FAILED",
  ALREADY_CLAIMED: "CONFLICT",
  NOT_ACTIVATABLE: "BAD_REQUEST",
  NO_ITEM: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof EventError) throw new TRPCError({ code: EVENT_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const eventsRouter = router({
  list: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return { events: await listEvents(ctx.db, player, new Date(), await getFactionConfig(ctx.db, player.galaxyId)) };
    } catch (err) {
      rethrow(err);
    }
  }),

  claim: playerProcedure
    .input(z.object({ eventId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [progression, xpMultiplier] = await Promise.all([
          getProgressionConfig(ctx.db, player.galaxyId),
          getXpMultiplier(ctx.db, player.galaxyId),
        ]);
        const result = await claimEvent(ctx.db, { playerId: player.id, eventId: input.eventId, progression, xpMultiplier });
        return { player: await playerStateFor(ctx.db, result.player), granted: result.granted, skippedItems: result.skippedItems };
      } catch (err) {
        rethrow(err);
      }
    }),

  equipItem: playerProcedure
    .input(z.object({ itemId: z.string().min(1).max(64), equip: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await setEquippedItem(ctx.db, { playerId: player.id, itemId: input.itemId, equip: input.equip });
        return { player: await playerStateFor(ctx.db, result.player), equipped: result.equipped };
      } catch (err) {
        rethrow(err);
      }
    }),

  activateItem: playerProcedure
    .input(z.object({ itemId: z.string().min(1).max(64) }))
    .output(z.object({ player: playerState, effect: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await activateEventItem(ctx.db, { playerId: player.id, itemId: input.itemId });
        return { player: await playerStateFor(ctx.db, result.player), effect: result.effect };
      } catch (err) {
        rethrow(err);
      }
    }),
});
