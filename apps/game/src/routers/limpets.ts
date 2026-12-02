/**
 * Limpets router (design signed 2026-07-14) — plant / list / destroy.
 * The paid shipyard sweep lives on ship.sweepLimpets (it's a yard service);
 * latch + track side effects ride nav.move / nav.warp / nav.wormhole.
 */
import { TRPCError } from "@trpc/server";
import { router, limpetDestroyInput, limpetDestroyOutput, limpetPlantOutput, limpetsListOutput } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getLimpetConfig, getOrdnanceCatalog, ConfigError } from "../repos/config.js";
import { OrdnanceError } from "../repos/ordnance.js";
import { LimpetError, destroyLimpet, listLimpets, plantLimpet } from "../repos/limpets.js";

const LIMPET_ERROR_CODES: Record<LimpetError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  LIMPET_CAP: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_INVENTORY: "PRECONDITION_FAILED",
  NO_SUCH_LIMPET: "NOT_FOUND",
  NO_SHIPYARD: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof LimpetError) throw new TRPCError({ code: LIMPET_ERROR_CODES[err.code], message: err.message });
  // Placement rules are shared with ordnance (no-deploy zones).
  if (err instanceof OrdnanceError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const limpetsRouter = router({
  /** Plant in the current sector: consumes one Limpet Tracker item, 0 turns, mines placement rules. */
  plant: playerProcedure.output(limpetPlantOutput).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [config, catalog] = await Promise.all([
        getLimpetConfig(ctx.db, player.galaxyId),
        getOrdnanceCatalog(ctx.db, player.galaxyId),
      ]);
      const result = await plantLimpet(ctx.db, { playerId: player.id, config, catalog });
      return {
        player: await playerStateFor(ctx.db, result.player),
        limpet: { id: result.limpetId, sectorNumber: result.sectorNumber, createdAt: result.createdAt.toISOString() },
        remaining: result.remaining,
      };
    } catch (err) {
      rethrow(err);
    }
  }),

  /** The owner's trackers: planted (waiting) + attached (last-known sector). */
  list: playerProcedure.output(limpetsListOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const config = await getLimpetConfig(ctx.db, player.galaxyId);
      const rows = await listLimpets(ctx.db, player);
      const planted = rows
        .filter((r) => r.state === "planted")
        .map((r) => ({ id: r.id, sectorNumber: r.sectorNumber, createdAt: r.createdAt.toISOString() }));
      const attached = rows
        .filter((r) => r.state === "attached")
        .map((r) => ({
          id: r.id,
          targetHandle: r.targetHandle ?? "unknown",
          targetShipClass: r.targetShipClass ?? "unknown",
          lastKnownSector: r.lastKnownSector,
          attachedAt: r.attachedAt!.toISOString(),
          // null = a Warrant-planted eternal tracker (never expires).
          expiresAt: r.expiresAt?.toISOString() ?? null,
        }));
      return { max: config.maxPerPlayer, total: rows.length, planted, attached };
    } catch (err) {
      rethrow(err);
    }
  }),

  /** Self-destruct one of yours — destroyed, not refunded. */
  destroy: playerProcedure
    .input(limpetDestroyInput)
    .output(limpetDestroyOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        await destroyLimpet(ctx.db, { playerId: player.id, limpetId: input.limpetId });
        return { destroyed: true as const };
      } catch (err) {
        rethrow(err);
      }
    }),
});
