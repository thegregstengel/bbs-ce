/**
 * Trade router — market spec v1.0 §6. buy / sell / port (quote sheet).
 * Catalog comes from game_config via the cached reader; xpMultiplier from
 * the galaxy config row (same source nav's exploration XP uses).
 */
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import {
  router,
  tradeExecuteInput,
  tradeOutput,
  tradeQuoteInput,
  tradeQuoteOutput,
  tradeRouteHintOutput,
  portInfoInput,
  portInfoOutput,
} from "@bbs/contracts";
import { tradeRouteHintFor } from "../repos/firstHour.js";
import { DockingError } from "../repos/docking.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import {
  getCaptureConfig,
  getCorpAlignmentConfig,
  getMarketCatalog,
  getShipCatalog,
  getSmugglingConfig,
  getTurnCosts,
  ConfigError,
  getXpMultiplier,
} from "../repos/config.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { TradeError, executeBuy, executeSell, getPortInfo, quoteTrade, type TradeResult } from "../repos/trade.js";
import { quoteContraband } from "../repos/smuggling.js";
import { archetypesWithService } from "../repos/portServices.js";

const TRADE_ERROR_CODES: Record<TradeError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NO_SUCH_PORT: "NOT_FOUND",
  NOT_AT_PORT: "PRECONDITION_FAILED",
  PORT_DESTROYED: "PRECONDITION_FAILED",
  UNKNOWN_COMMODITY: "BAD_REQUEST",
  NOT_SOLD_HERE: "PRECONDITION_FAILED",
  INSUFFICIENT_STOCK: "PRECONDITION_FAILED",
  INSUFFICIENT_CARGO: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_HOLDS: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof TradeError) throw new TRPCError({ code: TRADE_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/** THE season XP dial — one accessor (repos/config.ts), not a local copy. */
async function xpMultiplierOf(db: Parameters<typeof getActiveEnrollment>[0], galaxyId: string): Promise<number> {
  return getXpMultiplier(db as never, galaxyId);
}

async function toTradeOutput(db: unknown, result: TradeResult) {
  return {
    player: await playerStateFor(db, result.player),
    cargo: result.cargo,
    totals: { unitPrice: result.unitPrice, ...result.totals },
    stock: result.stock,
    // Sell legs only — real cost-basis accounting, absent on buys.
    ...(result.costBasis !== undefined ? { costBasis: result.costBasis } : {}),
    ...(result.profit !== undefined ? { profit: result.profit } : {}),
    ...(result.boostBonus !== undefined ? { boostBonus: result.boostBonus } : {}),
  };
}

export const tradeRouter = router({
  buy: playerProcedure
    .input(tradeExecuteInput)
    .output(tradeOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, capture, shipCatalog, corpAlignment] = await Promise.all([
          getMarketCatalog(ctx.db, player.galaxyId),
          getCaptureConfig(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getCorpAlignmentConfig(ctx.db, player.galaxyId),
        ]);
        const result = await executeBuy(ctx.db, {
          capture,
          corpAlignment,
          shipCatalog,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.trade,
          playerId: player.id,
          portId: input.portId,
          commodity: input.commodity,
          units: input.units,
          catalog,
          xpMultiplier: await xpMultiplierOf(ctx.db, player.galaxyId),
        });
        return await toTradeOutput(ctx.db, result);
      } catch (err) {
        rethrow(err);
      }
    }),

  sell: playerProcedure
    .input(tradeExecuteInput)
    .output(tradeOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, capture, corpAlignment] = await Promise.all([
          getMarketCatalog(ctx.db, player.galaxyId),
          getCaptureConfig(ctx.db, player.galaxyId),
          getCorpAlignmentConfig(ctx.db, player.galaxyId),
        ]);
        const result = await executeSell(ctx.db, {
          capture,
          corpAlignment,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.trade,
          playerId: player.id,
          portId: input.portId,
          commodity: input.commodity,
          units: input.units,
          catalog,
          xpMultiplier: await xpMultiplierOf(ctx.db, player.galaxyId),
        });
        return await toTradeOutput(ctx.db, result);
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Guided first trade run (#427) — "buy here, sell there, here's your
   * profit": the best run within a few jumps at live prices, or null. Free
   * (no turns, no writes); the mobile first-hour card reads it.
   */
  routeHint: playerProcedure.output(tradeRouteHintOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await tradeRouteHintFor(ctx.db, player);
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * Exact lot quote (#490, additive): a whole trade prices at the lot-average
   * state, so a big lot's unit price is worse than the per-unit sheet. Same
   * domain call the trade charges by. Free — no turns, no writes.
   */
  quote: playerProcedure
    .input(tradeQuoteInput)
    .output(tradeQuoteOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getMarketCatalog(ctx.db, player.galaxyId);
        const q = await quoteTrade(ctx.db, player, input, catalog);
        return { unitPrice: q.unitPrice, ...q.totals, stockAfter: q.stockAfter };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Free quote sheet (v1 getPortInfo): effective prices at current state. */
  port: playerProcedure
    .input(portInfoInput)
    .output(portInfoOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getMarketCatalog(ctx.db, player.galaxyId);
        // Sale-scan floor + §3 sale quote ride along when the smuggling module is seeded.
        const smuggling = await getSmugglingConfig(ctx.db, player.galaxyId).catch(() => undefined);
        const info = await getPortInfo(ctx.db, player, input.portId, catalog, smuggling?.config);
        if (!smuggling) return info;
        const contraband = await quoteContraband(ctx.db, player, {
          catalog: smuggling.contraband,
          market: catalog,
          config: smuggling.config,
          shipCatalog: await getShipCatalog(ctx.db, player.galaxyId),
          fenceArchetypes: archetypesWithService(catalog, "blackmarket"),
        });
        return { ...info, contraband };
      } catch (err) {
        rethrow(err);
      }
    }),
});
