/**
 * Combat router — conflict spec §2 core leg + hull spec v1.0: initiate,
 * pending/confirm (NPC leg), and the escape-pod destination choice.
 */
import { randomInt } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { router, combatInitiateInput, combatOutput, podDestinationInput, podDestinationOutput } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getBountyConfig, getMarketCatalog, getShipCatalog, getTurnCosts, ConfigError } from "../repos/config.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { CombatError, initiateCombat } from "../repos/combat.js";
import type { CombatResult } from "@bbs/domain";
import { PodError, choosePodDestination } from "../repos/destruction.js";
import { toShipDetail } from "../repos/ship.js";
import { clearPendingCombat, resolveLivePendingEncounter } from "../repos/npc.js";
import { pendingCombatOutput } from "@bbs/contracts";

const COMBAT_ERROR_CODES: Record<CombatError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  PVP_DISABLED: "PRECONDITION_FAILED",
  SAFE_TERRITORY: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
  TARGET_IMMUNE: "PRECONDITION_FAILED",
  SAME_CORP: "PRECONDITION_FAILED",
  NOT_HERE: "PRECONDITION_FAILED",
  NO_SUCH_TARGET: "NOT_FOUND",
  TARGET_PROTECTED: "PRECONDITION_FAILED",
  SELF_TARGET: "BAD_REQUEST",
};

function rethrow(err: unknown): never {
  if (err instanceof CombatError) throw new TRPCError({ code: COMBAT_ERROR_CODES[err.code], message: err.message });
  if (err instanceof PodError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/**
 * Recap fields the client renders (v2.1.1): pre-fight snapshots, per-side
 * losses and resolved powers straight off the resolver — the result screen
 * showed zeros for every stat because none of this ever reached the wire.
 */
function recapSides(result: CombatResult) {
  return {
    you: {
      ship: result.preCombat.attacker,
      attrition: result.effects.attrition.attacker,
      power: result.calculations.attackerPower,
    },
    target: {
      ship: result.preCombat.defender,
      attrition: result.effects.attrition.defender,
      power: result.calculations.defenderPower,
    },
  };
}

export const combatRouter = router({
  initiate: playerProcedure
    .input(combatInitiateInput)
    .output(combatOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [shipCatalog, market, bounty] = await Promise.all([
          getShipCatalog(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getBountyConfig(ctx.db, player.galaxyId),
        ]);
        const outcome = await initiateCombat(ctx.db, {
          playerId: player.id,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.combat,
          target: input.targetPlayerId
            ? { kind: "player", playerId: input.targetPlayerId }
            : { kind: "npc", npcId: input.npcId! },
          allowRetreat: input.allowRetreat,
          shipCatalog,
          market,
          bounty,
          seed: randomInt(2 ** 31),
        });
        const sides = recapSides(outcome.result);
        return {
          winner: outcome.result.winner,
          winProbability: outcome.result.calculations.winProbability,
          retreat: {
            attempted: outcome.result.calculations.retreatAttempted,
            chance: outcome.result.calculations.retreatChance ?? 0,
            succeeded: outcome.result.calculations.retreatSucceeded,
          },
          loot: { credits: outcome.lootCredits, cargo: outcome.lootCargo },
          bounty: { credits: outcome.bountyCollected, claims: outcome.bountyClaims },
          you: {
            player: await playerStateFor(ctx.db, outcome.attacker.player),
            ...sides.you,
            hullDamage: outcome.attacker.hullDamage,
            shipDestroyed: outcome.attacker.destroyed,
          },
          target: outcome.defender
            ? {
                // Insignia-decorated (epithet): "«handle», «epithet»".
                name: outcome.defender.decoratedHandle,
                kind: "player" as const,
                ...sides.target,
                hullDamage: outcome.defender.hullDamage,
                destroyed: outcome.defender.destroyed,
                killed: outcome.defender.destroyed,
              }
            : {
                name: outcome.npc!.name,
                kind: "npc" as const,
                ...sides.target,
                hullDamage: 0,
                destroyed: outcome.npc!.killed,
                killed: outcome.npc!.killed,
              },
          seed: outcome.seed,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Escape-pod destination (hull spec §6): Sector 0 or the player's starbase;
   * activates the first garage ship (free SS Starter if the garage emptied).
   */
  choosePodDestination: playerProcedure
    .input(podDestinationInput)
    .output(podDestinationOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [outcome, shipCatalog] = await Promise.all([
          choosePodDestination(ctx.db, { playerId: player.id, destination: input.destination }),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        return {
          player: await playerStateFor(ctx.db, outcome.player),
          ship: toShipDetail(outcome.ship, shipCatalog),
          starterGranted: outcome.starterGranted,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * The live non-aggressive contact, if any (conflict spec §6). "Live" means
   * the contact is still HERE — see resolveLivePendingEncounter for the
   * un-dismissable-prompt bug that taught us to check.
   */
  pending: playerProcedure.output(pendingCombatOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const live = await resolveLivePendingEncounter(ctx.db, player);
    if (!live) return null;
    return { npcId: live.row.npcId, npcName: live.npc.name, expiresAt: live.row.expiresAt.toISOString() };
  }),

  /** Commit the pending contact — deterministic under its stored seed. Fleeing = just let it expire. */
  confirm: playerProcedure.output(combatOutput).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    // Same resolver the query uses, so a contact that has moved on (or that
    // the player has walked away from) is CLEARED here rather than left for
    // initiateCombat to reject with NOT_HERE after the clear step it never
    // reaches.
    const live = await resolveLivePendingEncounter(ctx.db, player);
    if (!live) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No pending encounter" });
    const row = live.row;
    try {
      const [shipCatalog, market, bounty] = await Promise.all([
        getShipCatalog(ctx.db, player.galaxyId),
        getMarketCatalog(ctx.db, player.galaxyId),
        getBountyConfig(ctx.db, player.galaxyId),
      ]);
      const outcome = await initiateCombat(ctx.db, {
        playerId: player.id,
        turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.combat,
        target: { kind: "npc", npcId: row.npcId },
        allowRetreat: false,
        shipCatalog,
        market,
        bounty,
        seed: row.seed,
      });
      await clearPendingCombat(ctx.db, player.id);
      const sides = recapSides(outcome.result);
      return {
        winner: outcome.result.winner,
        winProbability: outcome.result.calculations.winProbability,
        retreat: { attempted: false, chance: 0, succeeded: false },
        loot: { credits: outcome.lootCredits, cargo: outcome.lootCargo },
        bounty: { credits: outcome.bountyCollected, claims: outcome.bountyClaims },
        you: {
          player: await playerStateFor(ctx.db, outcome.attacker.player),
          ...sides.you,
          hullDamage: outcome.attacker.hullDamage,
          shipDestroyed: outcome.attacker.destroyed,
        },
        target: {
          name: outcome.npc!.name,
          kind: "npc" as const,
          ...sides.target,
          hullDamage: 0,
          destroyed: outcome.npc!.killed,
          killed: outcome.npc!.killed,
        },
        seed: outcome.seed,
      };
    } catch (err) {
      rethrow(err);
    }
  }),
});
