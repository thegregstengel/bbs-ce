/** Port services router — provisions + intel + the Exchange's price board. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState, buyIntelInput } from "@bbs/contracts";
import { DockingError } from "../repos/docking.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getDefenseContractConfig, getMarketCatalog, ConfigError } from "../repos/config.js";
import {
  PortServiceError,
  archetypesWithService,
  buyDefenseContract,
  voidDefenseContract,
  buyIntel,
  buyProvisions,
  priceBoard,
  PRICE_BOARD,
} from "../repos/portServices.js";

const ERROR_CODES: Record<PortServiceError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SERVICE: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  CYCLE_LIMIT: "CONFLICT",
  TANK_FULL: "PRECONDITION_FAILED",
  NOTHING_TO_REVEAL: "PRECONDITION_FAILED",
  NO_SUCH_SECTOR: "NOT_FOUND",
  ALREADY_CHARTED: "CONFLICT",
  NOT_IMMUNE: "PRECONDITION_FAILED",
  PRICE_CHANGED: "CONFLICT",
};

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  // Targeted intel's ALREADY_CHARTED carries a gameCode (house shape: cause →
  // error.data); every pre-3.0 code keeps its exact old shape.
  if (err instanceof PortServiceError && err.code === "ALREADY_CHARTED") {
    throw new TRPCError({ code: ERROR_CODES[err.code], message: err.message, cause: Object.assign(new Error(err.message), { gameCode: err.code }) });
  }
  if (err instanceof PortServiceError) throw new TRPCError({ code: ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const portServicesRouter = router({
  buyProvisions: playerProcedure
    // Hard transport bound only — the real ration is turn_costs.provisionMaxPerCycle,
    // enforced in the repo (CYCLE_LIMIT) so seasons can retune it without a deploy.
    .input(
      z.object({
        turns: z.number().int().min(1).max(250),
        // #369 (additive): the escalating total the client showed. When sent,
        // the buy fails PRICE_CHANGED rather than charge more; when absent
        // (Play 2.6.0) the repo delivers only what fits the legacy quote.
        maxCost: z.number().int().min(0).optional(),
      })
    )
    // `turnsGranted` may be less than requested: the tank clamps at maxTurns
    // and the charge follows the delivery (v2.0.8).
    .output(
      z.object({
        player: playerState,
        cost: z.number(),
        turnsGranted: z.number(),
        boughtThisCycle: z.number(),
        /** #369: what the NEXT provision this cycle costs. */
        nextPrice: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const market = await getMarketCatalog(ctx.db, player.galaxyId);
        const suppliesArchetypes = archetypesWithService(market, "supplies");
        const result = await buyProvisions(ctx.db, {
          playerId: player.id,
          turns: input.turns,
          suppliesArchetypes,
          maxCost: input.maxCost,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          cost: result.cost,
          turnsGranted: result.turnsGranted,
          boughtThisCycle: result.boughtThisCycle,
          nextPrice: result.nextPrice,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  buyIntel: playerProcedure
    // STARNAV §9 Q1 (additive): `{ sector }` buys exactly that visit; no input = five nearest.
    .input(buyIntelInput)
    .output(
      z.object({
        player: playerState,
        revealed: z.array(
          z.object({
            number: z.number(),
            region: z.string(),
            territory: z.string(),
            /** Player-bestowed sector name, null when nobody has named it. */
            sectorName: z.string().nullable(),
            hasPort: z.boolean(),
            hasPlanet: z.boolean(),
            /**
             * Named points of interest (gap #37) — `type` is the POI's own key
             * (port archetype / landmark type / "planet" / "wormhole").
             */
            pois: z.array(z.object({ type: z.string(), name: z.string() })),
          })
        ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const market = await getMarketCatalog(ctx.db, player.galaxyId);
        const intelArchetypes = market.archetypes
          .filter((a) => a.services.includes("tavern") || a.services.includes("research"))
          .map((a) => a.key);
        const result = await buyIntel(ctx.db, { playerId: player.id, intelArchetypes, sector: input?.sector });
        return { player: await playerStateFor(ctx.db, result.player), revealed: result.revealed };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Defense contract (§16): purchasable PvP immunity where the `defense`
   * service operates. Wallet-only; stacks additively on any live window.
   */
  buyDefenseContract: playerProcedure
    .output(z.object({ player: playerState, cost: z.number(), immunityUntil: z.string(), hours: z.number() }))
    .mutation(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [market, config] = await Promise.all([
          getMarketCatalog(ctx.db, player.galaxyId),
          getDefenseContractConfig(ctx.db, player.galaxyId),
        ]);
        const defenseArchetypes = archetypesWithService(market, "defense");
        const result = await buyDefenseContract(ctx.db, { playerId: player.id, defenseArchetypes, config });
        return {
          player: await playerStateFor(ctx.db, result.player),
          cost: result.cost,
          immunityUntil: result.immunityUntil.toISOString(),
          hours: config.hours,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Void the defense contract (#412): end combat immunity now, anywhere,
   * no refund — immunity blocks your own attacks and mines.
   */
  voidDefenseContract: playerProcedure.output(z.object({ player: playerState })).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const result = await voidDefenseContract(ctx.db, { playerId: player.id });
      return { player: await playerStateFor(ctx.db, result.player) };
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * The Price Board (walkthrough items 12/21) — service-gated to the sector's
   * priceboard port (the Merchant Exchange). Zero turns, zero credits: live
   * prices + stock for every port in sectors the player has visited, capped
   * at the nearest PRICE_BOARD.maxPorts.
   */
  priceBoard: playerProcedure
    .output(
      z.object({
        ports: z.array(
          z.object({
            portId: z.string(),
            name: z.string(),
            archetype: z.string(),
            sectorNumber: z.number(),
            distance: z.number(),
            commodities: z.array(
              z.object({
                commodity: z.string(),
                sells: z.boolean(),
                stock: z.number(),
                maxStock: z.number(),
                buyPrice: z.number(),
                sellPrice: z.number(),
              })
            ),
          })
        ),
        visiblePorts: z.number(),
        truncated: z.boolean(),
        maxPorts: z.number(),
      })
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const market = await getMarketCatalog(ctx.db, player.galaxyId);
        const priceboardArchetypes = archetypesWithService(market, "priceboard");
        const result = await priceBoard(ctx.db, { playerId: player.id, priceboardArchetypes, catalog: market });
        return { ...result, maxPorts: PRICE_BOARD.maxPorts };
      } catch (err) {
        rethrow(err);
      }
    }),
});
