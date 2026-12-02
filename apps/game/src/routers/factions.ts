/** Faction router — the identity surface (factions spec §1-§4 + §14 wanted UI). */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq, ne } from "drizzle-orm";
import { bounties, ports, sectorVisits } from "@bbs/db";
import { router } from "@bbs/contracts";
import {
  alignmentTier,
  dockingDeniedBy,
  factionBenefit,
  factionHeatOutlook,
  REGISTRY_ARCHETYPES,
  type FactionBountySource,
  factionSideOf,
  guildBuyMultiplier,
  standingRank,
  type FactionId,
} from "@bbs/domain";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { getBountyConfig, getFactionConfig } from "../repos/config.js";
import { warrantAmountNow } from "@bbs/jobs";

/** Wanted-status row (#352) — one per faction with a live warrant or heat. */
const wantedStatusRow = z.object({
  faction: z.enum(["federation", "pirate"]),
  /** Live warrant amount (0 = no active warrant, e.g. a hunter collected it). */
  bountyAmount: z.number(),
  /** Offences the faction still holds against you (past your last settlement). */
  heat: z.number(),
  /** The √-stacking step your NEXT offence takes (domain factionHeatOutlook). */
  next: z.object({
    heat: z.number(),
    /** Warrant the next offence sets, by the offending NPC's tier T1..T5. */
    amountByTier: z.array(z.number()),
  }),
  /** Formula knobs: warrant = min(base × tierMult × √heat, cap). */
  formula: z.object({ base: z.number(), tierMultipliers: z.array(z.number()), cap: z.number() }),
  /** That faction's NPCs attack on sight: warrant live AND heat above `shootOnSightHeat` (#415, npc.ts override). */
  shootOnSight: z.boolean(),
  /** Where to settle: the issuing faction's capital registry. */
  settleAt: z.object({
    portName: z.string().nullable(),
    /** Null unless you have been to that sector (or the capital is gone). */
    sectorNumber: z.number().nullable(),
    /** The capital refuses you docking for ordinary services (alignment gate)... */
    refusesDocking: z.boolean(),
    /** ...but it always lets you in to settle its own warrant (#410). */
    settleAllowedWhenRefused: z.boolean(),
    /** Using any OTHER service there while wanted seizes the warrant from your wallet if it covers it. */
    arrestOnDock: z.boolean(),
  }),
  /** Heat cools with time (#415) — false only when the galaxy's `heatHalfLifeHours` is 0. */
  decays: z.boolean(),
  /** #415 (additive): heat halves every this many hours (0 = never cools). */
  halfLifeHours: z.number().optional(),
  /** #415 (additive): when heat next drops by at least one (ISO), null at zero heat / no decay. */
  nextDecayAt: z.string().nullable().optional(),
  /** #415 (additive): when heat cools to the shoot-on-sight threshold (ISO); null unless above it now. */
  shootOnSightEndsAt: z.string().nullable().optional(),
  /** #415 (additive): NPCs shoot on sight only while heat is ABOVE this. */
  shootOnSightHeat: z.number().optional(),
});
type WantedStatusRow = z.infer<typeof wantedStatusRow>;

const CLAIM_TO_SOURCE: Record<"federation" | "pirate", FactionBountySource> = {
  federation: "federation",
  pirate: "pirate_syndicate",
};

export const factionsRouter = router({
  me: playerProcedure
    .output(
      z.object({
        alignment: z.number(),
        side: z.string(),
        tier: z.string(),
        benefits: z.object({
          combatBonus: z.number(),
          serviceDiscount: z.number(),
          /** Guild buy-side price multiplier at saturation-tracked standing. */
          guildBuyMultiplier: z.number(),
        }),
        standings: z.record(z.string(), z.object({ value: z.number(), rank: z.string() })),
        /** Membership thresholds the client renders gates against. */
        thresholds: z.object({ memberAlignment: z.number(), eliteAlignment: z.number(), memberStanding: z.number() }),
        /**
         * Live faction bounties on YOU (§14 wanted UI): docking at that
         * faction's capital is an arrest (wallet ≥ amount) or a denial.
         */
        wantedBy: z.array(z.object({ faction: z.enum(["federation", "pirate"]), amount: z.number() })),
        /**
         * #352 (additive): the full wanted picture per faction — heat, the
         * next √ step, shoot-on-sight, where to settle. Null if the bounty
         * config is unavailable. Older clients ignore it.
         */
        wantedStatus: z.array(wantedStatusRow).nullable(),
      })
    )
    .query(async ({ ctx }) => {
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
      const { player } = enrollment;
      const config = await getFactionConfig(ctx.db, player.galaxyId);
      const benefit = factionBenefit(player.alignment, config);
      const raw = (player.standing ?? {}) as Record<string, number>;
      const standings = Object.fromEntries(
        (["federation", "pirate", "guild"] as FactionId[]).map((f) => [
          f,
          { value: raw[f] ?? 0, rank: standingRank(f, raw[f] ?? 0, config) },
        ])
      );
      // Heat cools (#415): read every warrant at its value NOW (pure — a
      // query writes nothing; the lazy sweeps lapse zeroed rows).
      const now = new Date();
      const stats = (player.stats ?? {}) as Record<string, number>;
      let bountyConfig: Awaited<ReturnType<typeof getBountyConfig>> | null = null;
      try {
        bountyConfig = await getBountyConfig(ctx.db, player.galaxyId);
      } catch {
        bountyConfig = null; // bounty config missing — the legacy wantedBy still renders
      }
      const liveBounties = await ctx.db
        .select({ source: bounties.source, amount: bounties.amount })
        .from(bounties)
        .where(
          and(
            eq(bounties.galaxyId, player.galaxyId),
            eq(bounties.targetPlayerId, player.id),
            eq(bounties.status, "active"),
            ne(bounties.source, "player")
          )
        );
      const wantedBy = new Map<"federation" | "pirate", number>();
      for (const bounty of liveBounties) {
        const faction = bounty.source === "federation" ? ("federation" as const) : ("pirate" as const);
        const amount = bountyConfig ? warrantAmountNow(bountyConfig, bounty, stats, now) : bounty.amount;
        if (amount <= 0) continue; // cooled to zero — lapsed
        wantedBy.set(faction, (wantedBy.get(faction) ?? 0) + amount);
      }
      let wantedStatus: WantedStatusRow[] | null = null;
      if (bountyConfig) {
        const rows: WantedStatusRow[] = [];
        for (const faction of ["federation", "pirate"] as const) {
          const outlook = factionHeatOutlook(bountyConfig, stats, CLAIM_TO_SOURCE[faction], now.getTime());
          const bountyAmount = wantedBy.get(faction) ?? 0;
          if (bountyAmount === 0 && outlook.heat === 0) continue;
          const archetype = REGISTRY_ARCHETYPES[faction];
          const [capital] = await ctx.db
            .select({ name: ports.name, sectorNumber: ports.sectorNumber })
            .from(ports)
            .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.archetype, archetype), eq(ports.destroyed, false)))
            .limit(1);
          let knownSector: number | null = null;
          if (capital) {
            const [visit] = await ctx.db
              .select({ n: sectorVisits.sectorNumber })
              .from(sectorVisits)
              .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, capital.sectorNumber)))
              .limit(1);
            if (visit || player.sectorNumber === capital.sectorNumber) knownSector = capital.sectorNumber;
          }
          rows.push({
            faction,
            bountyAmount,
            heat: outlook.heat,
            next: { heat: outlook.nextHeat, amountByTier: outlook.nextAmountByTier },
            formula: { base: outlook.base, tierMultipliers: outlook.tierMultipliers, cap: outlook.cap },
            shootOnSight: bountyAmount > 0 && outlook.heat > outlook.shootOnSightHeat,
            settleAt: {
              portName: capital?.name ?? null,
              sectorNumber: knownSector,
              refusesDocking: dockingDeniedBy(player.alignment, archetype, config) === faction,
              settleAllowedWhenRefused: true,
              arrestOnDock: bountyAmount > 0 && player.credits >= bountyAmount,
            },
            decays: outlook.halfLifeHours > 0,
            halfLifeHours: outlook.halfLifeHours,
            nextDecayAt: outlook.nextDecayAt !== null ? new Date(outlook.nextDecayAt).toISOString() : null,
            shootOnSightEndsAt: outlook.shootOnSightEndsAt !== null ? new Date(outlook.shootOnSightEndsAt).toISOString() : null,
            shootOnSightHeat: outlook.shootOnSightHeat,
          });
        }
        wantedStatus = rows;
      }
      return {
        alignment: player.alignment,
        side: factionSideOf(player.alignment, config),
        tier: alignmentTier(player.alignment),
        benefits: {
          combatBonus: benefit,
          serviceDiscount: benefit,
          guildBuyMultiplier: guildBuyMultiplier(raw.guild ?? 0, config),
        },
        standings,
        thresholds: {
          memberAlignment: config.memberAlignment,
          eliteAlignment: config.eliteAlignment,
          memberStanding: config.memberStanding,
        },
        wantedBy: [...wantedBy].map(([faction, amount]) => ({ faction, amount })),
        wantedStatus,
      };
    }),
});
