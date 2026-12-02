/** Trading post router — build/upgrade/refill/collect/rob. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState, tradingPostBuyInput, tradingPostBuyOutput, tradingPostShelfOutput } from "@bbs/contracts";
import {
  TradingPostError,
  buildTradingPost,
  collectTradingPost,
  refillTradingPost,
  robTradingPost,
  upgradeTradingPost,
} from "@bbs/jobs";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { buyFromTradingPost, getTradingPostShelf } from "../repos/tradingPostShop.js";
import { getMarketCatalog, getPlanetConfig, getShipCatalog } from "../repos/config.js";
import { tradingPostRestockConfig } from "@bbs/domain";

const ERROR_CODES: Record<TradingPostError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NOT_YOURS: "FORBIDDEN",
  NOT_HERE: "PRECONDITION_FAILED",
  EXISTS: "CONFLICT",
  NO_POST: "NOT_FOUND",
  MAXED: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_STORED: "PRECONDITION_FAILED",
  ALIGNMENT_GATE: "PRECONDITION_FAILED",
  EMPTY_TILL: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof TradingPostError) throw new TRPCError({ code: ERROR_CODES[err.code], message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

const planetInput = z.object({ planetId: z.string().uuid() });

export const tradingPostsRouter = router({
  build: playerProcedure.input(planetInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const result = await buildTradingPost(ctx.db, { playerId: player.id, planetId: input.planetId });
      return { player: await playerStateFor(ctx.db, result.player), postId: result.postId };
    } catch (err) {
      rethrow(err);
    }
  }),

  upgrade: playerProcedure.input(planetInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const result = await upgradeTradingPost(ctx.db, { playerId: player.id, planetId: input.planetId });
      return { player: await playerStateFor(ctx.db, result.player), level: result.level, cost: result.cost };
    } catch (err) {
      rethrow(err);
    }
  }),

  refill: playerProcedure
    .input(planetInput.extend({ commodity: z.string().min(1).max(32), units: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const planetConfig = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await refillTradingPost(ctx.db, {
          playerId: player.id,
          ...input,
          restock: tradingPostRestockConfig(planetConfig),
        });
        return { stock: result.stock };
      } catch (err) {
        rethrow(err);
      }
    }),

  collect: playerProcedure
    .input(planetInput)
    .output(z.object({ player: playerState, collected: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await collectTradingPost(ctx.db, { playerId: player.id, planetId: input.planetId });
        return { player: await playerStateFor(ctx.db, result.player), collected: result.collected };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** What a visitor can buy here, and what each unit costs them. */
  shelf: playerProcedure
    .input(z.object({ planetId: z.string().uuid() }))
    .output(tradingPostShelfOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [market, planetConfig] = await Promise.all([
          getMarketCatalog(ctx.db, player.galaxyId),
          getPlanetConfig(ctx.db, player.galaxyId),
        ]);
        return await getTradingPostShelf(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          market,
          planetConfig,
        });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Buy off the shelves. Credits land in the owner's till (a rob target). */
  buy: playerProcedure
    .input(tradingPostBuyInput)
    .output(tradingPostBuyOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [market, shipCatalog, planetConfig] = await Promise.all([
          getMarketCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getPlanetConfig(ctx.db, player.galaxyId),
        ]);
        const result = await buyFromTradingPost(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          commodity: input.commodity,
          units: input.units,
          market,
          shipCatalog,
          planetConfig,
        });
        const refreshed = await requirePlayer(ctx.db, ctx.auth.uid);
        return {
          player: await playerStateFor(ctx.db, refreshed),
          unitPrice: result.unitPrice,
          units: result.units,
          total: result.total,
          remainingStock: result.remainingStock,
          planetName: result.planetName,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  rob: playerProcedure
    .input(planetInput)
    .output(z.object({ player: playerState, loot: z.number(), bounty: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await robTradingPost(ctx.db, { playerId: player.id, planetId: input.planetId });
        return { player: await playerStateFor(ctx.db, result.player), loot: result.loot, bounty: result.bounty };
      } catch (err) {
        rethrow(err);
      }
    }),
});
