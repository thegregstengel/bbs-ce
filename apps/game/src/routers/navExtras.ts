/** Nav extras router — beacons, notes, landmark interaction. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { galaxies } from "@bbs/db";
import { FAVORITE_TAG_MAX_LENGTH } from "@bbs/domain";
import { router, playerState, hazardDamageReport, exploredSectorsInput, exploredSectorsOutput } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getHazardConfig, getTurnCosts } from "../repos/config.js";
import { NavExtrasError, assertNoteSaveAllowed, deployBeacon, interactLandmark, listBeacons, listExploredSectors, listSectorNotes, removeBeacon, setSectorNote } from "../repos/navExtras.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { csprngUniform } from "../util/rng.js";

const ERROR_CODES: Record<NavExtrasError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  NOT_HERE: "PRECONDITION_FAILED",
  NO_BEACON: "NOT_FOUND",
  BEACON_EXISTS: "CONFLICT",
  NO_LANDMARK: "NOT_FOUND",
  COOLDOWN: "CONFLICT",
  DEPLETED: "PRECONDITION_FAILED",
  BAD_MESSAGE: "BAD_REQUEST",
  INSUFFICIENT_INVENTORY: "PRECONDITION_FAILED",
  NO_MARK: "PRECONDITION_FAILED",
  ALREADY_NAMED: "CONFLICT",
  BAD_NAME: "BAD_REQUEST",
  NOTE_RATE_LIMITED: "CONFLICT",
};

function rethrow(err: unknown): never {
  if (err instanceof NavExtrasError) {
    throw new TRPCError({
      code: ERROR_CODES[err.code],
      message: err.message,
      // House shape (same as the chat gate): gameCode + structured details on the cause.
      cause: Object.assign(new Error(err.message), { gameCode: err.code, ...(err.details ? { details: err.details } : {}) }),
    });
  }
  // v1 parity: exhausted turns surface as CONFLICT with the reset countdown.
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const navExtrasRouter = router({
  deployBeacon: playerProcedure
    .input(z.object({ message: z.string().min(1).max(140) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await deployBeacon(ctx.db, { playerId: player.id, message: input.message });
        return { player: await playerStateFor(ctx.db, result.player), beaconId: result.beaconId, remaining: result.remaining };
      } catch (err) {
        rethrow(err);
      }
    }),

  removeBeacon: playerProcedure
    .input(z.object({ beaconId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const turnCosts = await getTurnCosts(ctx.db, player.galaxyId);
        const result = await removeBeacon(ctx.db, {
          playerId: player.id,
          beaconId: input.beaconId,
          turnCost: turnCosts.costs.beaconDestroy,
        });
        return {
          removed: true,
          // False = you recalled your own (free); true = you shot out a
          // foreign one and paid the turn.
          destroyed: result.destroyed,
          sectorNumber: result.sectorNumber,
          ownerHandle: result.ownerHandle,
          player: await playerStateFor(ctx.db, result.player),
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  setNote: playerProcedure
    .input(
      z.object({
        sectorNumber: z.number().int().min(0),
        note: z.string().max(280).nullable().optional(),
        favorite: z.boolean().optional(),
        /** Free-text category for a starred sector (#416); null/empty clears it. */
        tag: z.string().max(FAVORITE_TAG_MAX_LENGTH * 2).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        // starnav-spec §8: 60 saves / 10 min per captain, soft (CONFLICT +
        // retryAfterSeconds; a refused save never reaches game_log).
        await assertNoteSaveAllowed(ctx.db, { userId: ctx.auth.uid });
        await setSectorNote(ctx.db, {
          playerId: player.id,
          sectorNumber: input.sectorNumber,
          ...(input.note !== undefined ? { note: input.note } : {}),
          ...(input.favorite !== undefined ? { favorite: input.favorite } : {}),
          ...(input.tag !== undefined ? { tag: input.tag } : {}),
        });
        return { saved: true };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** The captain's annotated/starred sectors (v1 sectorNotes list). */
  notes: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const rows = await listSectorNotes(ctx.db, player.id);
    return {
      notes: rows.map((r: (typeof rows)[number]) => ({
        sectorNumber: r.sectorNumber,
        note: r.note ?? "",
        favorite: r.favorite,
        tag: r.favoriteTag ?? null,
        lastVisitedAt: r.lastVisitedAt.toISOString(),
      })),
    };
  }),

  /**
   * The explored-sectors browser (gap #31): every sector this captain has
   * charted, paged and filterable, with what each one holds. `sector_visits`
   * has always had this; the client could only ever see 8 recents.
   */
  exploredSectors: playerProcedure
    .input(exploredSectorsInput)
    .output(exploredSectorsOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const result = await listExploredSectors(ctx.db, player, {
        limit: input.limit,
        offset: input.offset,
        search: input.search,
        region: input.region,
        favorite: input.favorite,
        tag: input.tag,
        has: input.has,
        sort: input.sort,
      });
      return {
        total: result.total,
        chartedTotal: result.chartedTotal,
        regions: result.regions,
        tags: result.tags,
        hasMore: input.offset + result.sectors.length < result.total,
        sectors: result.sectors.map((s) => ({
          ...s,
          firstVisitedAt: s.firstVisitedAt.toISOString(),
          lastVisitedAt: s.lastVisitedAt.toISOString(),
        })),
      };
    }),

  /** Beacons: my deployments + everything glowing in my current sector. */
  beacons: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const { mine, inSector } = await listBeacons(ctx.db, player);
    return {
      beacons: mine.map((b: (typeof mine)[number]) => ({ id: b.id, sectorNumber: b.sectorNumber, message: b.message, createdAt: b.createdAt.toISOString() })),
      sectorBeacons: inSector.map((b: (typeof inSector)[number]) => ({
        id: b.id,
        message: b.message,
        handle: b.handle,
        /** Season insignia beaconMark glyph ("☠") — null for the unmarked. */
        mark: b.mark,
        createdAt: b.createdAt.toISOString(),
      })),
    };
  }),

  interactLandmark: playerProcedure
    .output(
      z.object({
        player: playerState,
        effect: z.string(),
        xpGained: z.number(),
        creditsGained: z.number(),
        jumpedTo: z.number().nullable(),
        budgetRemaining: z.number().nullable(),
        depleted: z.boolean(),
        /** §16: jump-gate exits roll arrival hazards like every forced jump. */
        hazardDamage: hazardDamageReport,
      })
    )
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [galaxy] = await ctx.db
          .select({ sectorCount: galaxies.sectorCount })
          .from(galaxies)
          .where(eq(galaxies.id, player.galaxyId));
        const result = await interactLandmark(ctx.db, {
          playerId: player.id,
          rng: csprngUniform,
          sectorCount: galaxy?.sectorCount ?? 500,
          hazard: { config: await getHazardConfig(ctx.db, player.galaxyId), rng: csprngUniform },
        });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),
});
