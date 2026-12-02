/**
 * Seasons repo (game side): CREATION (S1.4 generator pipeline). Lifecycle —
 * leave/end/auto-end — lives in @bbs/jobs (packages/jobs/src/seasonEnd.ts)
 * so the WORKER can auto-end seasons at their planned endAt; re-exported
 * here for the router.
 */
import { eq } from "drizzle-orm";
import { auditLog, galaxies, seasons, type Db } from "@bbs/db";
import {
  CHAT_POST_GATE,
  LAY_MINES_GATE,
  NEXT_SEASON_GATES,
  epicScalingForSeason,
  planSeasonLadder,
  type MarketCatalog,
  type SeasonLadderPlan,
} from "@bbs/domain";
import { SeasonError, measurePreviousSeasonPace, pinSeasonHullEconomy, pinSeasonProgression, pinSeasonScoring } from "@bbs/jobs";
export { SeasonError, endSeason, leaveSeason, endDueSeasons, type SeasonStanding } from "@bbs/jobs";
import { generateGalaxy } from "./generation.js";

/** Above this, generation is DEFERRED to the worker (an in-request 50k
 * create 504'd at Cloud Run's 300s cap and starved the instance). */
export const INLINE_GENERATION_MAX_SECTORS = 5_000;

/**
 * THE next-season ladder plan (#388): the previous season's measured pace →
 * the divisor that lands the cap at 80% of THIS season for the median
 * captain. The console preview and createSeason both call it, so what the
 * operator saw before creating is what gets pinned. `divisorOverride` is the
 * operator's escape hatch (still validated: the ladder must fit the season).
 */
export async function planNextSeasonLadder(
  db: Db,
  input: { seasonId?: string; durationDays?: number | null; divisorOverride?: number | null; now?: Date }
): Promise<SeasonLadderPlan> {
  const pace = await measurePreviousSeasonPace(db, {
    ...(input.seasonId ? { excludeGalaxyId: input.seasonId } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  return planSeasonLadder({ pace, durationDays: input.durationDays ?? null, divisorOverride: input.divisorOverride ?? null });
}

/** What the console's season-create form shows before creating (#384/#385/#387/#388). */
export async function previewSeasonRuleset(
  db: Db,
  input: { seasonId?: string; durationDays?: number | null; divisorOverride?: number | null }
) {
  const ladder = await planNextSeasonLadder(db, input);
  const scaling = epicScalingForSeason(input.durationDays ?? null);
  const gateOf = (kind: string, key: string) => NEXT_SEASON_GATES.find((g) => g.contentKind === kind && g.contentKey === key)?.minLevel ?? null;
  return {
    ladder,
    tradeXpMode: "profit" as const,
    gates: NEXT_SEASON_GATES.map((g) => ({ contentKind: g.contentKind, contentKey: g.contentKey, minLevel: g.minLevel })),
    chatMinLevel: gateOf(CHAT_POST_GATE.contentKind, CHAT_POST_GATE.contentKey),
    layMinesMinLevel: gateOf(LAY_MINES_GATE.contentKind, LAY_MINES_GATE.contentKey),
    epicScaling: scaling,
  };
}

export async function createSeason(
  db: Db,
  input: {
    adminUserId: string;
    id: string;
    name: string;
    seed: string;
    sectorCount: number;
    maxPlayers: number;
    durationDays?: number | undefined;
    /** #388: operator override of the measured divisor (console). */
    ladderDivisor?: number | undefined;
    /** The galaxy's PvP switch at birth; omitted = on (the column default). */
    pvpEnabled?: boolean | undefined;
    market: MarketCatalog;
  }
): Promise<{ seasonId: string; deferred: boolean }> {
  const [existing] = await db.select().from(seasons).where(eq(seasons.id, input.id)).limit(1);
  if (existing) throw new SeasonError("EXISTS", "That season id is taken");

  // Pin THIS season's progression curve to `galaxy:<id>` FIRST (100-ladder;
  // ordering per the 2026-08-16 review, finding 3). The pin can refuse — a
  // season that cannot complete its own ladder throws ConfigError — and it
  // must refuse BEFORE anything exists: pinned after creation, a throw here
  // left a live, joinable season permanently unpinned (reading the mutable
  // global row — the exact hazard pinning prevents), with no retry path
  // because re-creating hits "season id is taken". game_config scope is
  // plain text with no galaxy FK, so pinning first is safe; if a later step
  // fails, the orphan row is inert and a retried create re-pins over it.
  const ladder = await planNextSeasonLadder(db, {
    seasonId: input.id,
    durationDays: input.durationDays ?? null,
    divisorOverride: input.ladderDivisor ?? null,
  });
  const pinned = await pinSeasonProgression(db, {
    galaxyId: input.id,
    durationDays: input.durationDays ?? null,
    ladder,
    updatedBy: input.adminUserId,
  });
  // W4 next-season rules (#395 PvP loot caps, #396 trade-in rung refund) —
  // pinned the same way, same ordering rationale. Galaxies created before
  // this shipped have no row and keep the legacy rules.
  await pinSeasonHullEconomy(db, { galaxyId: input.id, updatedBy: input.adminUserId });
  // W4 next-season rules (#386/#389/#391/#392): Dominion counts, one season
  // score, economy awards — pinned to `galaxy:<id>` at creation, same
  // contract as the curve pin above. The live galaxy has no such row and
  // keeps its classic podium, boards and award set.
  await pinSeasonScoring(db, { galaxyId: input.id, updatedBy: input.adminUserId });

  const deferred = input.sectorCount > INLINE_GENERATION_MAX_SECTORS;
  if (deferred) {
    // Big world: insert the shell; the worker sweep (resumeStuckGenerations,
    // every scheduler ping) builds it at full CPU with no request timeout.
    // The season sits in 'creating' (unjoinable, unlisted) until the world
    // is real; the sweep flips it to active.
    await db.insert(galaxies).values({
      id: input.id,
      name: input.name,
      seed: input.seed,
      sectorCount: input.sectorCount,
      status: "generating",
    });
  } else {
    await generateGalaxy(db, {
      id: input.id,
      name: input.name,
      seed: input.seed,
      sectorCount: input.sectorCount,
      market: input.market,
      createdBy: input.adminUserId,
    });
  }
  // One write covers both insert paths above (the shell and the generator),
  // and it lands before the season row exists — nobody can join a galaxy
  // whose PvP switch is not yet what the operator asked for.
  if (input.pvpEnabled === false) {
    await db.update(galaxies).set({ pvpEnabled: false }).where(eq(galaxies.id, input.id));
  }
  const startAt = new Date();
  await db.insert(seasons).values({
    id: input.id,
    galaxyId: input.id,
    name: input.name,
    status: deferred ? "creating" : "active",
    startAt,
    // Planned end — the worker's endDueSeasons sweep runs the FULL ceremony
    // when it passes. Null = open-ended (admin ends manually).
    endAt: input.durationDays ? new Date(startAt.getTime() + input.durationDays * 86_400_000) : null,
    maxPlayers: input.maxPlayers,
    createdBy: input.adminUserId,
  });
  // Events: seed the season chase arcs (idempotent, additive).
  const { seedSeasonEvents, generateDailyEvents } = await import("./events.js");
  await seedSeasonEvents(db, input.id, null);
  await generateDailyEvents(db, input.id);
  await db.insert(auditLog).values({
    actorUserId: input.adminUserId,
    action: "season.create",
    targetKind: "season",
    targetId: input.id,
    after: {
      name: input.name,
      seed: input.seed,
      sectorCount: input.sectorCount,
      maxPlayers: input.maxPlayers,
      durationDays: input.durationDays ?? null,
      pvpEnabled: input.pvpEnabled ?? true,
      // W4 next-season ruleset, as pinned (#384/#387/#388).
      ruleset: {
        tradeXpMode: pinned.tradeXpMode ?? null,
        divisor: pinned.curve.divisor,
        referenceXpPerDay: pinned.referenceXpPerDay,
        projectedCapDay: ladder.projectedCapDay,
        ladder: pinned.ladder ?? null,
        epicScaling: pinned.epicScaling ?? null,
      },
    },
  });
  return { seasonId: input.id, deferred };
}

