/** Fleet router — conflict spec §2. form / join / leave / my / strike. */
import { randomInt } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router } from "@bbs/contracts";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getBountyConfig, getProgressionConfig, getShipCatalog, getTurnCosts, ConfigError } from "../repos/config.js";
import { requireGate } from "../util/gates.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { FleetError, fleetStrike, formFleet, getMyFleet, joinFleet, leaveFleet, listJoinableFleets } from "../repos/fleet.js";

const FLEET_ERROR_CODES: Record<FleetError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_CORP: "PRECONDITION_FAILED",
  ALREADY_IN_FLEET: "CONFLICT",
  NO_FLEET: "NOT_FOUND",
  FLEET_FULL: "PRECONDITION_FAILED",
  NOT_LEADER: "FORBIDDEN",
  WRONG_CORP: "FORBIDDEN",
  NOT_ASSEMBLED: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED", // same shape as combat.initiate's solo IMMUNE
  PVP_GATES: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof FleetError) throw new TRPCError({ code: FLEET_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const fleetRouter = router({
  form: playerProcedure.output(z.object({ fleetId: z.string() })).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "fleet_lead");
    try {
      return await formFleet(ctx.db, { playerId: player.id });
    } catch (err) {
      rethrow(err);
    }
  }),

  join: playerProcedure.input(z.object({ fleetId: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "fleet_join");
    try {
      await joinFleet(ctx.db, { playerId: player.id, fleetId: input.fleetId });
      return { joined: true };
    } catch (err) {
      rethrow(err);
    }
  }),

  leave: playerProcedure.output(z.object({ disbanded: z.boolean() })).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await leaveFleet(ctx.db, { playerId: player.id });
    } catch (err) {
      rethrow(err);
    }
  }),

  my: playerProcedure
    .output(
      z
        .object({
          fleetId: z.string(),
          leaderPlayerId: z.string(),
          members: z.array(z.object({ playerId: z.string(), handle: z.string(), sectorNumber: z.number() })),
        })
        .nullable()
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const view = await getMyFleet(ctx.db, player.id);
      if (!view) return null;
      return { fleetId: view.fleet.id, leaderPlayerId: view.fleet.leaderPlayerId, members: view.members };
    }),

  /** Own-corp fleets with room (v2.0.6) — the join list's discovery path. */
  joinable: playerProcedure
    .output(
      z.array(
        z.object({
          fleetId: z.string(),
          leaderHandle: z.string(),
          leaderSectorNumber: z.number(),
          memberCount: z.number(),
        })
      )
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      return listJoinableFleets(ctx.db, player.id);
    }),

  strike: playerProcedure
    .input(z.object({ targetPlayerId: z.string().uuid() }))
    .output(
      z.object({
        winner: z.enum(["attacker", "defender", "escape"]),
        lootToCorp: z.number(),
        leaderLoss: z.number(),
        fleetAttrition: z.array(
          z.object({
            playerId: z.string(),
            fighters: z.number(),
            shields: z.number(),
            torps: z.number(),
            hull: z.number(),
            destroyed: z.boolean(),
          })
        ),
        defender: z.object({ handle: z.string(), hullDamage: z.number(), destroyed: z.boolean() }),
        seed: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [shipCatalog, bounty] = await Promise.all([
          getShipCatalog(ctx.db, player.galaxyId),
          getBountyConfig(ctx.db, player.galaxyId),
        ]);
        const outcome = await fleetStrike(ctx.db, {
          leaderPlayerId: player.id,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.fleetStrike,
          targetPlayerId: input.targetPlayerId,
          shipCatalog,
          bounty,
          seed: randomInt(2 ** 31),
        });
        return {
          winner: outcome.winner,
          lootToCorp: outcome.lootToCorp,
          leaderLoss: outcome.leaderLoss,
          fleetAttrition: outcome.memberAttrition,
          defender: {
            handle: outcome.defender.handle,
            hullDamage: outcome.defender.hullDamage,
            destroyed: outcome.defender.destroyed,
          },
          seed: outcome.seed,
        };
      } catch (err) {
        rethrow(err);
      }
    }),
});
