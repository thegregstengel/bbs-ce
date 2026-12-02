/**
 * Intel router — port informants (#374). Buoy tattles (#414) and the
 * sightings behind the wanted board's last-seen (#373) ride the nav arrival
 * hook; this surface is the paid half: list (+ price sheet) / hire / dismiss.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getIntelConfig, ConfigError } from "../repos/config.js";
import { DockingError } from "../repos/docking.js";
import { IntelError, dismissInformant, hireInformant, listInformants, type InformantRow } from "../repos/sectorIntel.js";

const INTEL_ERROR_CODES: Record<IntelError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_PORT: "PRECONDITION_FAILED",
  BAD_HOURS: "BAD_REQUEST",
  BAD_TARGET: "BAD_REQUEST",
  INFORMANT_CAP: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  NO_SUCH_INFORMANT: "NOT_FOUND",
};

function rethrow(err: unknown): never {
  if (err instanceof IntelError) throw new TRPCError({ code: INTEL_ERROR_CODES[err.code], message: err.message });
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

const informantRow = z.object({
  id: z.string(),
  sectorNumber: z.number(),
  portName: z.string(),
  /** Null = watching for anyone. */
  targetPlayerId: z.string().nullable(),
  targetHandle: z.string().nullable(),
  cost: z.number(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

const toWire = (r: InformantRow) => ({ ...r, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString() });

export const intelRouter = router({
  /** Your informants still on the job + the price sheet (the client quotes from the server's numbers). */
  informants: playerProcedure
    .output(
      z.object({
        informants: z.array(informantRow),
        pricing: z.object({
          costPerHour: z.number(),
          anyoneMultiplier: z.number(),
          minHours: z.number(),
          maxHours: z.number(),
          maxActive: z.number(),
        }),
      })
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, rows] = await Promise.all([getIntelConfig(ctx.db, player.galaxyId), listInformants(ctx.db, player)]);
        const inf = config.informant;
        return {
          informants: rows.map(toWire),
          pricing: {
            costPerHour: inf.costPerHour,
            anyoneMultiplier: inf.anyoneMultiplier,
            minHours: inf.minHours,
            maxHours: inf.maxHours,
            maxActive: inf.maxActivePerPlayer,
          },
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Hire an informant at a port in your sector: anyone (omit target) or one named captain. */
  hireInformant: playerProcedure
    .input(z.object({ hours: z.number().int().positive(), targetPlayerId: z.string().uuid().optional() }))
    .output(z.object({ player: playerState, informant: informantRow }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getIntelConfig(ctx.db, player.galaxyId);
        const result = await hireInformant(ctx.db, {
          playerId: player.id,
          hours: input.hours,
          targetPlayerId: input.targetPlayerId ?? null,
          config,
        });
        return { player: await playerStateFor(ctx.db, result.player), informant: toWire(result.informant) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Call an informant off early. No refund. */
  dismissInformant: playerProcedure
    .input(z.object({ informantId: z.string().uuid() }))
    .output(z.object({ ok: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        await dismissInformant(ctx.db, { playerId: player.id, informantId: input.informantId });
        return { ok: true as const };
      } catch (err) {
        rethrow(err);
      }
    }),
});
