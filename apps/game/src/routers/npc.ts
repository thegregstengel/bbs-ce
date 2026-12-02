/**
 * Trader NPC router (mercenaries & trader-interactions spec §4/§5) —
 * traderManifest / trade / rob. Prices and odds come off the wire; the client
 * carries no mirror of either.
 */
import { randomInt } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { router, npcIdInput, npcRobOutput, npcTradeInput, npcTradeOutput, traderManifestOutput } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import {
  ConfigError,
  getBountyConfig,
  getFactionConfig,
  getMarketCatalog,
  getMercenariesConfig,
  getNpcTables,
  getProgressionConfig,
  getRolesConfig,
  getShipCatalog,
  getSmugglingConfig,
  getTraderInteractionsConfig,
  getTurnCosts,
  getXpMultiplier,
} from "../repos/config.js";
import { requireGate } from "../util/gates.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { NpcTraderError, robTrader, traderManifest, tradeWithTrader, type TraderContext } from "../repos/npcTraders.js";

const NPC_ERROR_CODES: Record<NpcTraderError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  NO_SUCH_TARGET: "NOT_FOUND",
  NOT_HERE: "PRECONDITION_FAILED",
  NOT_A_TRADER: "BAD_REQUEST",
  IMMUNE: "PRECONDITION_FAILED",
  TXN_LIMIT: "PRECONDITION_FAILED",
  UNKNOWN_GOODS: "BAD_REQUEST",
  BAD_QUANTITY: "BAD_REQUEST",
  NOT_STOCKED: "PRECONDITION_FAILED",
  TRADER_WONT_BUY: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_CARGO: "PRECONDITION_FAILED",
  NO_SPACE: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof NpcTraderError) throw new TRPCError({ code: NPC_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

type ConfigDb = Parameters<typeof getMarketCatalog>[0];

/** The five catalogs both verbs need — loaded once, shared by trade and rob. */
async function loadTraderContext(db: ConfigDb, galaxyId: string): Promise<TraderContext> {
  const [config, market, smuggling, factions, shipCatalog] = await Promise.all([
    getTraderInteractionsConfig(db, galaxyId),
    getMarketCatalog(db, galaxyId),
    getSmugglingConfig(db, galaxyId),
    getFactionConfig(db, galaxyId),
    getShipCatalog(db, galaxyId),
  ]);
  return { config, market, contraband: smuggling.contraband, factions, shipCatalog };
}

/** THE season XP dial — one accessor (repos/config.ts), not a local copy. */
async function seasonXpMultiplier(db: ConfigDb, galaxyId: string): Promise<number> {
  return getXpMultiplier(db as never, galaxyId);
}

export const npcRouter = router({
  /** §4.1 free query: the trader's hold, quoted for you, plus §5.1 odds. */
  traderManifest: playerProcedure
    .input(npcIdInput)
    .output(traderManifestOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [ctxConfig, roles, mercs] = await Promise.all([
          loadTraderContext(ctx.db, player.galaxyId),
          getRolesConfig(ctx.db, player.galaxyId),
          getMercenariesConfig(ctx.db, player.galaxyId),
        ]);
        return await traderManifest(ctx.db, { playerId: player.id, npcId: input.npcId, ctx: ctxConfig, roles, mercs });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** §4 roadside deal — 1 turn, 3 transactions per trader. */
  trade: playerProcedure
    .input(npcTradeInput)
    .output(npcTradeOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const progression = await getProgressionConfig(ctx.db, player.galaxyId);
      const traderCtx = await loadTraderContext(ctx.db, player.galaxyId);
      // §4.2: buying off-market goods is the same career door as the fence.
      if (input.side === "buy" && traderCtx.contraband.rows.some((r) => r.key === input.commodity)) {
        requireGate(progression, player.xp, "action", "blackmarket_buy");
      }
      try {
        const [turnCosts, xpMultiplier] = await Promise.all([
          getTurnCosts(ctx.db, player.galaxyId),
          seasonXpMultiplier(ctx.db, player.galaxyId),
        ]);
        const result = await tradeWithTrader(ctx.db, {
          playerId: player.id,
          npcId: input.npcId,
          side: input.side,
          commodity: input.commodity,
          units: input.units,
          ctx: traderCtx,
          progression,
          xpMultiplier,
          turnCost: turnCosts.costs.npcTrade,
        });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * §5 ROB — deliberately NOT level-gated (danger-as-gate doctrine B1): the
   * Federation bounty and the Guild's price band are the gate.
   */
  rob: playerProcedure
    .input(npcIdInput)
    .output(npcRobOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [traderCtx, roles, mercs, progression, bounty, npcTables, turnCosts, xpMultiplier] = await Promise.all([
          loadTraderContext(ctx.db, player.galaxyId),
          getRolesConfig(ctx.db, player.galaxyId),
          getMercenariesConfig(ctx.db, player.galaxyId),
          getProgressionConfig(ctx.db, player.galaxyId),
          getBountyConfig(ctx.db, player.galaxyId),
          getNpcTables(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
          seasonXpMultiplier(ctx.db, player.galaxyId),
        ]);
        const result = await robTrader(ctx.db, {
          playerId: player.id,
          npcId: input.npcId,
          ctx: traderCtx,
          roles,
          mercs,
          progression,
          bounty,
          npcTables,
          xpMultiplier,
          turnCost: turnCosts.costs.npcRob,
          seed: randomInt(2 ** 31),
        });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),
});
