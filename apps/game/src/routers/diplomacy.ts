/** Diplomacy router — negotiating with pending encounters. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getDiplomacyConfig, getMarketCatalog, getNpcTables, getShipCatalog, ConfigError } from "../repos/config.js";
import {
  DiplomacyError,
  bribePatrol,
  bribePirate,
  jettisonCargo,
  jettisonContraband,
  robTrader,
  submitToScan,
  surrenderCargo,
  tradeWithTrader,
} from "../repos/diplomacy.js";
import { csprngUniform } from "../util/rng.js";

const DIPLOMACY_ERROR_CODES: Record<DiplomacyError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_PENDING: "PRECONDITION_FAILED",
  WRONG_NPC_TYPE: "BAD_REQUEST",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  ALIGNMENT_GATE: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  BAD_COMMODITY: "BAD_REQUEST",
  NO_SPACE: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof DiplomacyError) throw new TRPCError({ code: DIPLOMACY_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const diplomacyRouter = router({
  bribePirate: playerProcedure
    .output(z.object({ player: playerState, success: z.boolean(), cost: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getDiplomacyConfig(ctx.db, player.galaxyId);
        const result = await bribePirate(ctx.db, { playerId: player.id, config, rng: csprngUniform });
        return { player: await playerStateFor(ctx.db, result.player), success: result.success, cost: result.cost };
      } catch (err) {
        rethrow(err);
      }
    }),

  bribePatrol: playerProcedure
    .output(z.object({ player: playerState, success: z.boolean(), fine: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getDiplomacyConfig(ctx.db, player.galaxyId);
        const result = await bribePatrol(ctx.db, { playerId: player.id, config, rng: csprngUniform });
        return { player: await playerStateFor(ctx.db, result.player), success: result.success, fine: result.fine };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Surrender to a pirate: cargo fraction (or capped wallet shake on empty holds) — no fight, no alignment, 0 turns. */
  surrender: playerProcedure
    .output(z.object({ player: playerState, cargoTaken: z.number(), creditsTaken: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const tables = await getNpcTables(ctx.db, player.galaxyId);
        const result = await surrenderCargo(ctx.db, { playerId: player.id, tables });
        return { player: await playerStateFor(ctx.db, result.player), cargoTaken: result.cargoTaken, creditsTaken: result.creditsTaken };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Jettison a cargo fraction as a distraction — guaranteed pirate escape, no other penalty, 0 turns. */
  jettisonCargo: playerProcedure
    .output(z.object({ player: playerState, unitsJettisoned: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const tables = await getNpcTables(ctx.db, player.galaxyId);
        const result = await jettisonCargo(ctx.db, { playerId: player.id, tables });
        return { player: await playerStateFor(ctx.db, result.player), unitsJettisoned: result.unitsJettisoned };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Dump ALL contraband before a patrol scan — the free pre-scan alternative to submitScan. */
  jettisonContraband: playerProcedure
    .output(z.object({ player: playerState, unitsJettisoned: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await jettisonContraband(ctx.db, { playerId: player.id });
        return { player: await playerStateFor(ctx.db, result.player), unitsJettisoned: result.unitsJettisoned };
      } catch (err) {
        rethrow(err);
      }
    }),

  submitScan: playerProcedure
    // alignmentDelta = the alignment change actually applied (config
    // alignCleanScan when clean, post-clamp) — clients quote it, never a constant.
    .output(z.object({ player: playerState, clean: z.boolean(), alignmentDelta: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getDiplomacyConfig(ctx.db, player.galaxyId);
        const result = await submitToScan(ctx.db, { playerId: player.id, config });
        return { player: await playerStateFor(ctx.db, result.player), clean: result.clean, alignmentDelta: result.alignmentDelta };
      } catch (err) {
        rethrow(err);
      }
    }),

  trade: playerProcedure
    .input(
      z.object({
        side: z.enum(["buy", "sell"]),
        commodity: z.string().min(1).max(32),
        units: z.number().int().positive().max(1000),
      })
    )
    .output(z.object({ player: playerState, unitPrice: z.number(), total: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, market, shipCatalog] = await Promise.all([
          getDiplomacyConfig(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await tradeWithTrader(ctx.db, { playerId: player.id, ...input, config, market, shipCatalog });
        return { player: await playerStateFor(ctx.db, result.player), unitPrice: result.unitPrice, total: result.total };
      } catch (err) {
        rethrow(err);
      }
    }),

  rob: playerProcedure
    .output(z.object({ player: playerState, success: z.boolean(), loot: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getDiplomacyConfig(ctx.db, player.galaxyId);
        const result = await robTrader(ctx.db, { playerId: player.id, config, rng: csprngUniform });
        return { player: await playerStateFor(ctx.db, result.player), success: result.success, loot: result.loot };
      } catch (err) {
        rethrow(err);
      }
    }),
});
