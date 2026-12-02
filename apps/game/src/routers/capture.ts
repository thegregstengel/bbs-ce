/**
 * Capture router — conflict spec §3. attack / capture / raze / release.
 * The tax skim + nudges live in the trade transaction; upkeep runs per tick
 * (processPortUpkeep — pg-boss at S1.5).
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState, portInfoInput } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import {
  getCaptureConfig,
  getCorpAlignmentConfig,
  getProgressionConfig,
  getShipCatalog,
  getTurnCosts,
  ConfigError,
} from "../repos/config.js";
import { requireGate } from "../util/gates.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { csprngUniform } from "../util/rng.js";
import {
  CaptureError,
  attackPort,
  capturePort,
  fortifyPort,
  portControlStatus,
  razePort,
  releasePort,
} from "../repos/capture.js";
import { PortStakeError, buyPortStake, myPortStakes, portStakeQuote } from "../repos/portStakes.js";

const isoOrNull = z.string().nullable();

/** #358–#363 port-control card (additive — no 2.6.0 client calls it). */
const portControlStatusOutput = z.object({
  portId: z.string(),
  name: z.string(),
  archetype: z.string(),
  protected: z.boolean(),
  heldBy: z.object({ corpId: z.string(), corpName: z.string().nullable() }).nullable(),
  heldByMyCorp: z.boolean(),
  garrison: z.number(),
  garrisonShields: z.number(),
  seed: z.number(),
  fortifyCap: z.number(),
  fortifyCostPerFighter: z.number(),
  capturableUntil: isoOrNull,
  truceUntil: isoOrNull,
  razeLockedUntil: isoOrNull,
  attackCooldownUntil: isoOrNull,
  books: z.object({ levy: z.number(), upkeep: z.number(), net: z.number() }),
  holdings: z.object({ held: z.number(), cap: z.number() }).nullable(),
  /**
   * #362 holder P&L per day (domain heldPortPnl). taxSkim/trades/skimPerTrade
   * are the holding corp's own takings — null for everyone else.
   */
  pnl: z.object({
    perTick: z.object({ levy: z.number(), upkeep: z.number(), net: z.number() }),
    ticksPerDay: z.number(),
    perDay: z.object({
      levy: z.number(),
      stakeDividends: z.number(),
      holderLevy: z.number(),
      upkeep: z.number(),
      taxSkim: z.number().nullable(),
      net: z.number(),
    }),
    trades: z.number().nullable(),
    skimPerTrade: z.number().nullable(),
    /** 0 = the levy alone covers upkeep; null = a gap but no trades to measure by. */
    breakEvenTradesPerDay: z.number().nullable(),
    windowHours: z.number(),
  }),
});

/** #364 lawful port stake quote (additive — no 2.6.0 client calls it). */
const portStakeQuoteOutput = z.object({
  portId: z.string(),
  block: z.string().nullable(),
  blockReason: z.string().nullable(),
  lawful: z.boolean(),
  price: z.number(),
  levyShare: z.number(),
  levyPerTick: z.number(),
  dividendPerTick: z.number(),
  dividendPerDay: z.number(),
  stakes: z.object({ count: z.number(), max: z.number() }),
  myStakes: z.object({ count: z.number(), max: z.number() }),
  myStake: z
    .object({
      price: z.number(),
      levyShare: z.number(),
      dividendsEarned: z.number(),
      dividendPerDay: z.number(),
      createdAt: z.string(),
    })
    .nullable(),
});

const myPortStakesOutput = z.object({
  stakes: z.array(
    z.object({
      portId: z.string(),
      portName: z.string(),
      sectorNumber: z.number(),
      archetype: z.string(),
      heldBy: z.string().nullable(),
      price: z.number(),
      levyShare: z.number(),
      dividendsEarned: z.number(),
      dividendPerDay: z.number(),
      lastDividendAt: isoOrNull,
      createdAt: z.string(),
    })
  ),
  totalDividends: z.number(),
  totalInvested: z.number(),
  max: z.number(),
});

const CAPTURE_ERROR_CODES: Record<CaptureError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_PORT: "NOT_FOUND",
  PROTECTED: "PRECONDITION_FAILED",
  DESTROYED: "PRECONDITION_FAILED",
  TRUCE: "PRECONDITION_FAILED",
  COOLDOWN: "PRECONDITION_FAILED",
  NOT_CAPTURABLE: "PRECONDITION_FAILED",
  NO_CORP: "PRECONDITION_FAILED",
  HOLD_CAP: "PRECONDITION_FAILED",
  BANNER_CONFLICT: "PRECONDITION_FAILED",
  NOT_HOLDER: "FORBIDDEN",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
  OWN_PORT: "PRECONDITION_FAILED",
  RAZE_LOCKED: "PRECONDITION_FAILED",
  FORTIFY_FULL: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof PortStakeError) {
    throw new TRPCError({ code: err.code === "INSUFFICIENT_CREDITS" ? "PRECONDITION_FAILED" : "FORBIDDEN", message: err.message });
  }
  if (err instanceof CaptureError) throw new TRPCError({ code: CAPTURE_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const captureRouter = router({
  attack: playerProcedure
    .input(portInfoInput)
    .output(
      z.object({
        player: playerState,
        won: z.boolean(),
        winProbability: z.number(),
        garrison: z.number(),
        capturable: z.boolean(),
        skim: z.number(),
        /** Hull spec §3.3: siege losses spill to hull; hull 0 destroys. */
        hullDamage: z.number(),
        shipDestroyed: z.boolean(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "port_siege");
      try {
        const [config, shipCatalog] = await Promise.all([
          getCaptureConfig(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await attackPort(ctx.db, { playerId: player.id, portId: input.portId, config, shipCatalog, rng: csprngUniform });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  capture: playerProcedure
    .input(portInfoInput)
    .output(z.object({ player: playerState, corpId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, corpAlignment] = await Promise.all([
          getCaptureConfig(ctx.db, player.galaxyId),
          getCorpAlignmentConfig(ctx.db, player.galaxyId),
        ]);
        const result = await capturePort(ctx.db, {
          playerId: player.id,
          portId: input.portId,
          config,
          corpAlignment,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.captureFollowup,
        });
        return { player: await playerStateFor(ctx.db, result.player), corpId: result.corpId };
      } catch (err) {
        rethrow(err);
      }
    }),

  raze: playerProcedure
    .input(portInfoInput)
    .output(z.object({ player: playerState, loot: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, shipCatalog] = await Promise.all([
          getCaptureConfig(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await razePort(ctx.db, { playerId: player.id, portId: input.portId, config, shipCatalog, turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.captureFollowup });
        return { player: await playerStateFor(ctx.db, result.player), loot: result.loot };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** #358–#363: garrison, capture window, raze lock, the held port's books and your hold cap. */
  status: playerProcedure
    .input(portInfoInput)
    .output(portControlStatusOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, corpAlignment] = await Promise.all([
          getCaptureConfig(ctx.db, player.galaxyId),
          getCorpAlignmentConfig(ctx.db, player.galaxyId),
        ]);
        return await portControlStatus(ctx.db, { playerId: player.id, portId: input.portId, config, corpAlignment });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** #363: a holding-corp member buys garrison fighters (wallet-paid, capped at seed × fortifyCapMultiple). */
  fortify: playerProcedure
    .input(portInfoInput.extend({ fighters: z.number().int().positive().max(1_000_000) }))
    .output(z.object({ player: playerState, bought: z.number(), cost: z.number(), garrison: z.number(), cap: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getCaptureConfig(ctx.db, player.galaxyId);
        const result = await fortifyPort(ctx.db, { playerId: player.id, portId: input.portId, fighters: input.fighters, config });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** #364: the "Buy a stake" card for the docked port — price, projected dividend, why not. */
  stakeQuote: playerProcedure
    .input(portInfoInput)
    .output(portStakeQuoteOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getCaptureConfig(ctx.db, player.galaxyId);
        return await portStakeQuote(ctx.db, { playerId: player.id, portId: input.portId, config });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** #364: a lawful captain buys a silent-partner stake (price burned; dividends ride the 4h levy). */
  buyStake: playerProcedure
    .input(portInfoInput)
    .output(z.object({ player: playerState, price: z.number(), levyShare: z.number(), dividendPerDay: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getCaptureConfig(ctx.db, player.galaxyId);
        const result = await buyPortStake(ctx.db, { playerId: player.id, portId: input.portId, config });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** #364: the captain's stakes and the dividends each has paid. */
  myStakes: playerProcedure.output(myPortStakesOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const config = await getCaptureConfig(ctx.db, player.galaxyId);
      return await myPortStakes(ctx.db, { playerId: player.id, config });
    } catch (err) {
      rethrow(err);
    }
  }),

  release: playerProcedure.input(portInfoInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const config = await getCaptureConfig(ctx.db, player.galaxyId);
      await releasePort(ctx.db, { playerId: player.id, portId: input.portId, config });
      return { released: true };
    } catch (err) {
      rethrow(err);
    }
  }),
});
