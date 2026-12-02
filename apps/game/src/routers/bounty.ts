/**
 * Bounty router — conflict spec §7 + item 18. post / board / payoff /
 * redeemClaims. Collection happens inside PvP combat wins (player bounties
 * pay cash, faction bounties become registry claims); faction heat accrues
 * on NPC kills.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState } from "@bbs/contracts";
import { DockingError } from "../repos/docking.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getBountyConfig, getMarketCatalog, getProgressionConfig, ConfigError } from "../repos/config.js";
import { requireGate } from "../util/gates.js";
import { LAST_SEEN_AGES } from "@bbs/domain";
import { lastSeenFor } from "../repos/sectorIntel.js";
import { BountyError, listBounties, listOpenClaims, payoffBounty, postBounty, redeemClaims, registrySector } from "../repos/bounty.js";

const BOUNTY_ERROR_CODES: Record<BountyError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_OFFICE: "PRECONDITION_FAILED",
  BAD_TARGET: "PRECONDITION_FAILED",
  BAD_AMOUNT: "BAD_REQUEST",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  NO_BOUNTY: "NOT_FOUND",
  NOT_AT_REGISTRY: "PRECONDITION_FAILED",
};

/** A caller's unredeemed faction claims, grouped, with redeem-here gating. */
const claimGroup = z.object({
  faction: z.enum(["federation", "pirate"]),
  total: z.number(),
  count: z.number(),
  registrySector: z.number().nullable(),
  redeemableHere: z.boolean(),
});

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof BountyError) throw new TRPCError({ code: BOUNTY_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const bountyRouter = router({
  post: playerProcedure
    .input(z.object({ targetPlayerId: z.string().uuid(), amount: z.number().int().positive() }))
    .output(z.object({ player: playerState, total: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "bounty_post");
      try {
        const [config, market] = await Promise.all([
          getBountyConfig(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await postBounty(ctx.db, {
          playerId: player.id,
          targetPlayerId: input.targetPlayerId,
          amount: input.amount,
          config,
          market,
        });
        return { player: await playerStateFor(ctx.db, result.player), total: result.total };
      } catch (err) {
        rethrow(err);
      }
    }),

  board: playerProcedure
    .output(
      z.object({
        bounties: z.array(
          z.object({
            id: z.string(),
            targetPlayerId: z.string(),
            targetHandle: z.string(),
            source: z.string(),
            posterHandle: z.string().nullable(),
            postedByMe: z.boolean(),
            onMe: z.boolean(),
            amount: z.number(),
            expiresAt: z.string().nullable(),
            /**
             * #373 (additive): where the target was last SEEN arriving, as an
             * age bucket — null when the trail is cold (> 3 days) or they were
             * never seen. `sectorNumber` is null when the trail ends on a
             * planet the caller hasn't found (#338). Cloaked arrivals count
             * only for callers whose sensors see through cloaks.
             *
             * #500: a sighting's sector publishes only once it is an hour old
             * (a trail, not a feed), so `age` is never `under_1h` any more —
             * the newest sighting at least that old is what shows here.
             */
            lastSeen: z.object({ sectorNumber: z.number().nullable(), age: z.enum(LAST_SEEN_AGES) }).nullable().optional(),
            /**
             * #500 (additive): the target arrived somewhere within the last
             * hour — "seen recently", no sector. Kept OFF `lastSeen` because
             * 2.8–2.10 clients word `sectorNumber: null` as "the trail goes
             * dark at an uncharted planet"; they simply don't show this.
             */
            seenRecently: z.boolean().optional(),
          })
        ),
        /** The caller's unredeemed faction claims (item 18). */
        claims: z.array(claimGroup),
        /** Live head money on the caller (player + faction sources). */
        totalOnMe: z.number(),
        /**
         * #581 (additive): the caller's own faction warrants and WHERE each
         * settles — the issuing registry's sector, and whether the caller is
         * standing in it. One row per faction source (heat stacks onto one
         * warrant). Clients render the Pay Off entry point from this.
         */
        payoffs: z.array(
          z.object({
            source: z.enum(["federation", "pirate_syndicate"]),
            faction: z.enum(["federation", "pirate"]),
            amount: z.number(),
            registrySector: z.number().nullable(),
            payableHere: z.boolean(),
          })
        ),
      })
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const [rows, claims] = await Promise.all([listBounties(ctx.db, player.galaxyId), listOpenClaims(ctx.db, player)]);
      const seen = await lastSeenFor(ctx.db, player, rows.map((r) => r.targetPlayerId));
      const bounties = rows.map((r) => ({
        id: r.id,
        targetPlayerId: r.targetPlayerId,
        targetHandle: r.targetHandle,
        source: r.source,
        posterHandle: r.posterHandle,
        postedByMe: r.postedByPlayerId === player.id,
        onMe: r.targetPlayerId === player.id,
        amount: r.amount,
        expiresAt: r.expiresAt?.toISOString() ?? null,
        lastSeen: seen.get(r.targetPlayerId)?.trail ?? null,
        seenRecently: seen.get(r.targetPlayerId)?.seenRecently ?? false,
      }));
      const payoffs = [];
      for (const [source, faction] of [
        ["federation", "federation"],
        ["pirate_syndicate", "pirate"],
      ] as const) {
        const amount = bounties.filter((b) => b.onMe && b.source === source).reduce((sum, b) => sum + b.amount, 0);
        if (amount <= 0) continue;
        const registry = await registrySector(ctx.db, player.galaxyId, faction);
        payoffs.push({ source, faction, amount, registrySector: registry, payableHere: registry !== null && registry === player.sectorNumber });
      }
      return {
        bounties,
        claims,
        totalOnMe: bounties.filter((b) => b.onMe).reduce((sum, b) => sum + b.amount, 0),
        payoffs,
      };
    }),

  /**
   * Redeem ALL of one faction's claims, in person at its registry (item 18):
   * federation at the Sector 0 stardock, pirate at the pirate haven. 0 turns.
   */
  redeemClaims: playerProcedure
    .input(z.object({ faction: z.enum(["federation", "pirate"]) }))
    .output(z.object({ player: playerState, paid: z.number(), count: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await redeemClaims(ctx.db, { playerId: player.id, faction: input.faction });
        return { player: await playerStateFor(ctx.db, result.player), paid: result.paid, count: result.count };
      } catch (err) {
        rethrow(err);
      }
    }),

  payoff: playerProcedure
    .input(z.object({ source: z.enum(["federation", "pirate_syndicate"]) }))
    .output(z.object({ player: playerState, paid: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, market] = await Promise.all([
          getBountyConfig(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
        ]);
        const result = await payoffBounty(ctx.db, { playerId: player.id, source: input.source, config, market });
        return { player: await playerStateFor(ctx.db, result.player), paid: result.paid };
      } catch (err) {
        rethrow(err);
      }
    }),
});
