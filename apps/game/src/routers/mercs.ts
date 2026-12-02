/**
 * Mercenary router (mercenaries & trader-interactions spec §2) — status /
 * hire / dismiss. The status query doubles as the tavern hire card's data
 * source, so the client never prices or gates a tier itself.
 */
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { ports } from "@bbs/db";
import {
  router,
  mercDismissOutput,
  mercHireInput,
  mercHireOutput,
  mercStatusOutput,
} from "@bbs/contracts";
import {
  canHireLine,
  meetsMercLevelGate,
  mercenariesWithSeasonGates,
  mercFactionForArchetype,
  mercLineOf,
  mercTierDisplayName,
} from "@bbs/domain";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { ConfigError, getMercenariesConfig, getProgressionConfig, getTurnCosts } from "../repos/config.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { MercError, dismissRetinue, getMercContract, hireRetinue, toRetinueStatus } from "../repos/mercs.js";

const MERC_ERROR_CODES: Record<MercError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_TAVERN: "PRECONDITION_FAILED",
  UNKNOWN_TIER: "BAD_REQUEST",
  ALIGNMENT_BLOCKED: "PRECONDITION_FAILED",
  LEVEL_GATED: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  NO_CONTRACT: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof MercError) throw new TRPCError({ code: MERC_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const mercsRouter = router({
  /** The retinue card: current contract + what this tavern will sign you to. */
  status: playerProcedure.output(mercStatusOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const [stored, progression] = await Promise.all([
      getMercenariesConfig(ctx.db, player.galaxyId),
      getProgressionConfig(ctx.db, player.galaxyId),
    ]);
    // #385: a pinned season's tier gates override the config's (absent = config levels).
    const config = mercenariesWithSeasonGates(stored, progression);
    const contractRow = await getMercContract(ctx.db, player.id);
    const contract = contractRow ? toRetinueStatus(contractRow, config) : null;

    const portRows = await ctx.db
      .select({ archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    let faction: "federation" | "pirate" | null = null;
    for (const row of portRows) {
      const candidate = mercFactionForArchetype(config, row.archetype);
      if (candidate) {
        faction = candidate;
        break;
      }
    }
    if (!faction) {
      return { contract, line: null, offers: [], blockedReason: null, maxContractTicks: config.maxContractTicks };
    }
    const line = { faction, name: mercLineOf(config, faction)?.line ?? faction };
    if (!canHireLine(player.alignment, faction, config)) {
      return {
        contract,
        line,
        offers: [],
        blockedReason: `The ${line.name} will not sign with someone of your reputation`,
        maxContractTicks: config.maxContractTicks,
      };
    }
    return {
      contract,
      line,
      offers: config.tiers.map((tier) => ({
        tierKey: tier.key,
        name: mercTierDisplayName(config, faction!, tier.key),
        bonus: tier.bonus,
        hireFee: tier.hireFee,
        wagePerTick: tier.wagePerTick,
        minLevel: tier.minLevel,
        affordable: player.credits >= tier.hireFee,
        meetsLevel: meetsMercLevelGate(player.xp, tier, progression.curve),
      })),
      blockedReason: null,
      maxContractTicks: config.maxContractTicks,
    };
  }),

  hire: playerProcedure
    .input(mercHireInput)
    .output(mercHireOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [stored, progression, turnCosts] = await Promise.all([
          getMercenariesConfig(ctx.db, player.galaxyId),
          getProgressionConfig(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
        ]);
        const config = mercenariesWithSeasonGates(stored, progression);
        const result = await hireRetinue(ctx.db, {
          playerId: player.id,
          tierKey: input.tierKey,
          config,
          progression,
          turnCost: turnCosts.costs.mercHire,
        });
        return { player: await playerStateFor(ctx.db, result.player), contract: result.status, fee: result.fee };
      } catch (err) {
        rethrow(err);
      }
    }),

  dismiss: playerProcedure.output(mercDismissOutput).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await dismissRetinue(ctx.db, { playerId: player.id });
    } catch (err) {
      rethrow(err);
    }
  }),
});
