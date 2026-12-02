/** Smuggling router — spec v1.0 §9 legs 1-2: fence buys + the sell side. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getMarketCatalog, getProgressionConfig, getShipCatalog, getSmugglingConfig, getTurnCosts, ConfigError } from "../repos/config.js";
import { requireGate } from "../util/gates.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { SmugglingError, buyContraband, sellContraband } from "../repos/smuggling.js";
import { archetypesWithService } from "../repos/portServices.js";
import { contrabandBuyFactor } from "@bbs/domain";
import { DockingError } from "../repos/docking.js";
import { csprngUniform } from "../util/rng.js";

const SMUGGLING_ERROR_CODES: Record<SmugglingError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  UNKNOWN_CONTRABAND: "BAD_REQUEST",
  NO_FENCE: "PRECONDITION_FAILED",
  NO_PORT: "PRECONDITION_FAILED",
  BAD_QUANTITY: "BAD_REQUEST",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_CARGO: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  NO_SPACE: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof SmugglingError) throw new TRPCError({ code: SMUGGLING_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/** Archetypes carrying the blackmarket service = the fences. */
function fencesOf(market: Awaited<ReturnType<typeof getMarketCatalog>>): string[] {
  return archetypesWithService(market, "blackmarket");
}

const tradeInput = z.object({ key: z.string().min(1).max(48), units: z.number().int().positive() });

export const smugglingRouter = router({
  catalog: playerProcedure
    .output(
      z.object({
        rows: z.array(
          z.object({
            key: z.string(),
            name: z.string(),
            mapsTo: z.string(),
            /** Fraction of the local honest price the fence charges (ruling 2026-09-22). */
            buyFactor: z.number(),
            maxUnitsPerTxn: z.number(),
            sellMultiplier: z.number(),
            riskTier: z.string(),
          })
        ),
      })
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const { contraband } = await getSmugglingConfig(ctx.db, player.galaxyId);
      return { rows: contraband.rows.map((r) => ({ ...r, buyFactor: contrabandBuyFactor(r) })) };
    }),

  buy: playerProcedure
    .input(tradeInput)
    .output(z.object({ player: playerState, cost: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "blackmarket_buy");
      try {
        const [{ contraband }, market, shipCatalog] = await Promise.all([
          getSmugglingConfig(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await buyContraband(ctx.db, {
          playerId: player.id,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.smuggleBuy,
          key: input.key,
          units: input.units,
          catalog: contraband,
          market,
          shipCatalog,
          fenceArchetypes: fencesOf(market),
        });
        return { player: await playerStateFor(ctx.db, result.player), cost: result.cost };
      } catch (err) {
        rethrow(err);
      }
    }),

  sell: playerProcedure
    .input(tradeInput)
    .output(
      z.object({
        player: playerState,
        detected: z.boolean(),
        proceeds: z.number(),
        fine: z.number(),
        unitPrice: z.number(),
        /** Credit Booster share of `proceeds` (0 when none/busted/at a loss). */
        boostBonus: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "contraband_sell");
      try {
        const [{ contraband, config }, market, shipCatalog] = await Promise.all([
          getSmugglingConfig(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await sellContraband(ctx.db, {
          playerId: player.id,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.smuggleSell,
          key: input.key,
          units: input.units,
          catalog: contraband,
          market,
          config,
          shipCatalog,
          fenceArchetypes: fencesOf(market),
          rng: csprngUniform,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          detected: result.detected,
          proceeds: result.proceeds,
          fine: result.fine,
          unitPrice: result.unitPrice,
          boostBonus: result.boostBonus,
        };
      } catch (err) {
        rethrow(err);
      }
    }),
});
