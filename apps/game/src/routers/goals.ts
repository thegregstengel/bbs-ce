/**
 * Goals & streaks routers — missions spec §4. Goals: season-scoped
 * Bronze/Silver/Gold ladders off the events action stream, catalog as
 * config. Streaks: account-level presence counter; milestone claims pay
 * into the ACTIVE enrollment (rewards are seasonal, the count is not).
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { epicRecommissions, galaxies, outboxEvents, playerGoals, players, streaks, users } from "@bbs/db";
import { router } from "@bbs/contracts";
import {
  EPIC_BASE_TIER,
  EPIC_RECOMMISSION_FEE,
  GOAL_GOLD_INSIGNIA,
  boostCredits,
  currentStreak,
  epicGoalStatus,
  epicNextTier,
  epicScalingFactors,
  epicTierFor,
  turnsAfterGrant,
  utcDay,
  type EpicEvalContext,
  type EpicScalingFactors,
  type GoalTierName,
  type ProgressionConfig,
  type StreakState,
} from "@bbs/domain";
import { activeCaptainCount, grantInsignia } from "@bbs/jobs";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getGoalsCatalog, getProgressionConfig, getShipCatalog, getStreaksConfig, getXpMultiplier, ConfigError } from "../repos/config.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import { postBrag } from "../repos/brags.js";
import { commissionEpicHull, heldEpicFamilies } from "../repos/epics.js";
import { recordCreditFlow } from "@bbs/jobs";

function rethrowConfig(err: unknown): never {
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/** Epic requirements evaluate against the live player row + the galaxy size (+ #387 scaling). */
function epicContextOf(player: PlayerRow, sectorCount: number, scaling?: EpicScalingFactors): EpicEvalContext {
  return {
    stats: (player.stats ?? {}) as Record<string, number>,
    standing: (player.standing ?? {}) as Record<string, number>,
    sectorCount,
    ...(scaling ? { scaling } : {}),
  };
}

/**
 * #387: the season's pinned epic scaling read against today's active
 * population. Unpinned galaxies (the live season) skip the count entirely
 * and evaluate every threshold as written.
 */
async function epicScalingFor(db: Parameters<typeof activeCaptainCount>[0], galaxyId: string, progression: ProgressionConfig | null) {
  if (!progression?.epicScaling) return undefined;
  return epicScalingFactors(progression.epicScaling, await activeCaptainCount(db, galaxyId));
}

export const goalsRouter = router({
  list: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const catalog = await getGoalsCatalog(ctx.db, player.galaxyId);
      const epicDefs = catalog.epicGoals ?? [];
      const ids = [...catalog.goals.map((g) => g.id), ...epicDefs.map((g) => g.id)];
      const rows = ids.length
        ? await ctx.db
            .select()
            .from(playerGoals)
            .where(and(eq(playerGoals.playerId, player.id), inArray(playerGoals.goalId, ids)))
        : [];
      const byGoal = new Map<string, (typeof rows)[number]>(rows.map((r: (typeof rows)[number]) => [r.goalId, r]));
      // Epic ladders read live stats/standing + the galaxy size (exploration
      // thresholds compute per-galaxy) instead of action-stream counters.
      const shipCatalog = epicDefs.length ? await getShipCatalog(ctx.db, player.galaxyId) : null;
      const galaxyRows = epicDefs.length
        ? await ctx.db.select({ sectorCount: galaxies.sectorCount }).from(galaxies).where(eq(galaxies.id, player.galaxyId))
        : [];
      // #383: which epics this captain still holds (any tier of the family),
      // which lost ones were already rebuilt this season, and the tier the
      // ladder grants them at.
      const progression = epicDefs.length ? await getProgressionConfig(ctx.db, player.galaxyId) : null;
      const epicCtx = epicContextOf(player, galaxyRows[0]?.sectorCount ?? 1, await epicScalingFor(ctx.db, player.galaxyId, progression));
      const heldEpics = shipCatalog ? await heldEpicFamilies(ctx.db, player.id, shipCatalog) : new Map<string, number>();
      const rebuilt = epicDefs.length
        ? new Set(
            (
              await ctx.db
                .select({ goalId: epicRecommissions.goalId })
                .from(epicRecommissions)
                .where(eq(epicRecommissions.playerId, player.id))
            ).map((r: { goalId: string }) => r.goalId)
          )
        : new Set<string>();
      const earnedTier = progression ? epicTierFor(progression, player.xp) : EPIC_BASE_TIER;
      const nextTier = progression ? epicNextTier(progression, player.xp) : null;
      return {
        goals: catalog.goals.map((goal) => {
          const row = byGoal.get(goal.id);
          const progress = row?.progress ?? 0;
          const claimed = new Set((row?.tiersClaimed as string[] | undefined) ?? []);
          return {
            id: goal.id,
            title: goal.title,
            description: goal.description,
            category: goal.category,
            progress,
            tiers: goal.tiers.map((tier) => ({
              name: tier.name,
              threshold: tier.threshold,
              rewards: tier.rewards,
              completed: progress >= tier.threshold,
              claimed: claimed.has(tier.name),
            })),
          };
        }),
        // Epic commissions (2026-07-15): one hull per ladder, once per season.
        epicGoals: epicDefs.map((goal) => {
          const status = epicGoalStatus(goal, epicCtx);
          const cls = shipCatalog?.classes.find((c) => c.key === goal.shipClassKey);
          const claimed = new Set((byGoal.get(goal.id)?.tiersClaimed as string[] | undefined) ?? []).has("Epic");
          const heldTier = heldEpics.get(goal.shipClassKey);
          const owned = heldTier !== undefined;
          const lost = claimed && !owned;
          const usedRebuild = rebuilt.has(goal.id);
          return {
            id: goal.id,
            title: goal.title,
            description: goal.description,
            category: goal.category,
            epic: true as const,
            ship: {
              classKey: goal.shipClassKey,
              name: cls?.name ?? goal.shipClassKey,
              // #383 (additive): the tier this epic flies at for you — the
              // held hull's, else the tier a commission would grant now —
              // and what opens the next one (null at T7).
              tier: heldTier ?? earnedTier,
              nextTier: nextTier ? { tier: nextTier.tier, unlock: nextTier.unlock } : null,
            },
            requirements: status.requirements,
            completed: status.completed,
            claimed,
            // Unchanged for older clients: a lost epic stays claimed and NOT
            // claimable (the paid rebuild is its own explicit action below).
            claimable: status.completed && !claimed,
            owned,
            lost,
            // #383: one paid rebuild per lost epic per season.
            recommission: {
              fee: EPIC_RECOMMISSION_FEE,
              usedThisSeason: usedRebuild,
              available: lost && !usedRebuild,
            },
          };
        }),
      };
    } catch (err) {
      rethrowConfig(err);
    }
  }),

  /**
   * Claim an epic ladder: verifies every requirement against the LOCKED
   * player row, grants the hull into the garage (inactive — like a pool
   * claim), announces the commission on the public feed, and marks the
   * claim (idempotent — once per player per season).
   */
  claimEpic: playerProcedure
    .input(z.object({ goalId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getGoalsCatalog(ctx.db, player.galaxyId);
        const shipCatalog = await getShipCatalog(ctx.db, player.galaxyId);
        const progression = await getProgressionConfig(ctx.db, player.galaxyId);
        const goal = (catalog.epicGoals ?? []).find((g) => g.id === input.goalId);
        if (!goal) throw new TRPCError({ code: "NOT_FOUND", message: "No such epic goal" });
        const shipClass = shipCatalog.classes.find((c) => c.key === goal.shipClassKey);
        if (!shipClass || !shipClass.epic) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Epic goal ${goal.id} names a non-epic hull` });
        }
        const galaxyRows = await ctx.db
          .select({ sectorCount: galaxies.sectorCount })
          .from(galaxies)
          .where(eq(galaxies.id, player.galaxyId));
        const epicScaling = await epicScalingFor(ctx.db, player.galaxyId, progression);

        return await ctx.db.transaction(async (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0]) => {
          // The player row is the claim mutex: the goal row may not exist yet
          // (epic progress lives on stats, not action counters), so locking
          // it can't serialize concurrent claims — the always-present player
          // row can. Read the claim state only AFTER holding it.
          const [locked] = await tx.select().from(players).where(eq(players.id, player.id)).for("update");
          const [row] = await tx
            .select()
            .from(playerGoals)
            .where(and(eq(playerGoals.playerId, player.id), eq(playerGoals.goalId, goal.id)));
          const claimed = ((row?.tiersClaimed as string[] | undefined) ?? []).slice();
          if (claimed.includes("Epic")) throw new TRPCError({ code: "CONFLICT", message: "Already commissioned" });

          const status = epicGoalStatus(goal, epicContextOf(locked!, galaxyRows[0]?.sectorCount ?? 1, epicScaling));
          if (!status.completed) {
            const unmet = status.requirements.filter((r) => !r.met).map((r) => r.label);
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Not yet earned: ${unmet.join("; ")}` });
          }

          // The commission: the hull lands in the garage, INACTIVE, already at
          // the tier its owner's level earns (#383 — a L93 claimant gets T6).
          const { ship } = await commissionEpicHull(tx, locked!, shipCatalog, progression, shipClass);

          claimed.push("Epic");
          await tx
            .insert(playerGoals)
            .values({ playerId: player.id, goalId: goal.id, progress: row?.progress ?? 0, tiersClaimed: claimed })
            .onConflictDoUpdate({ target: [playerGoals.playerId, playerGoals.goalId], set: { tiersClaimed: claimed } });

          // Public feed story: "«handle» has been commissioned: The Crimson Covenant".
          await tx.insert(outboxEvents).values({
            galaxyId: player.galaxyId,
            eventType: "PlayerCommissioned",
            payload: { handle: locked!.handle, classKey: shipClass.key, shipName: shipClass.name, goalId: goal.id },
          });

          return {
            ship: { id: ship!.id, classKey: ship!.classKey, name: ship!.name, active: ship!.active },
            granted: { shipName: shipClass.name },
          };
        });
      } catch (err) {
        rethrowConfig(err);
      }
    }),

  /**
   * Re-commission a LOST epic (#383): the ladder was claimed this season, no
   * hull of that epic's family survives (destroyed), and this is the first
   * rebuild of it this season. Charges EPIC_RECOMMISSION_FEE (credit sink
   * `epic_recommission`); the hull arrives at base stats at the tier its
   * owner's level earns. Once-per-season is the epic_recommissions unique
   * index — the insert IS the guard.
   */
  recommissionEpic: playerProcedure
    .input(z.object({ goalId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getGoalsCatalog(ctx.db, player.galaxyId);
        const shipCatalog = await getShipCatalog(ctx.db, player.galaxyId);
        const progression = await getProgressionConfig(ctx.db, player.galaxyId);
        const goal = (catalog.epicGoals ?? []).find((g) => g.id === input.goalId);
        if (!goal) throw new TRPCError({ code: "NOT_FOUND", message: "No such epic goal" });
        const shipClass = shipCatalog.classes.find((c) => c.key === goal.shipClassKey);
        if (!shipClass || !shipClass.epic) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Epic goal ${goal.id} names a non-epic hull` });
        }
        const fee = EPIC_RECOMMISSION_FEE;

        return await ctx.db.transaction(async (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0]) => {
          // Same mutex as claimEpic: the player row.
          const [locked] = await tx.select().from(players).where(eq(players.id, player.id)).for("update");
          const [row] = await tx
            .select()
            .from(playerGoals)
            .where(and(eq(playerGoals.playerId, player.id), eq(playerGoals.goalId, goal.id)));
          if (!((row?.tiersClaimed as string[] | undefined) ?? []).includes("Epic")) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Earn this commission before you can rebuild it" });
          }
          if ((await heldEpicFamilies(tx, player.id, shipCatalog)).has(goal.shipClassKey)) {
            throw new TRPCError({ code: "CONFLICT", message: `You still hold ${shipClass.name}` });
          }
          if (locked!.credits < fee) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Re-commissioning costs ${fee.toLocaleString("en-US")} credits` });
          }
          // The once-per-season guard: the unique (player, goal) index.
          const inserted = await tx
            .insert(epicRecommissions)
            .values({ galaxyId: player.galaxyId, playerId: player.id, goalId: goal.id, shipClassKey: shipClass.key, fee })
            .onConflictDoNothing()
            .returning({ id: epicRecommissions.id });
          if (inserted.length === 0) {
            throw new TRPCError({ code: "CONFLICT", message: "Already re-commissioned this season" });
          }
          const [updated] = await tx
            .update(players)
            .set({ credits: locked!.credits - fee })
            .where(eq(players.id, player.id))
            .returning();
          await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "epic_recommission", amount: fee });

          const { ship, shipClass: granted } = await commissionEpicHull(tx, locked!, shipCatalog, progression, shipClass);

          // The feed carries the rebuild like a commission (additive flag).
          await tx.insert(outboxEvents).values({
            galaxyId: player.galaxyId,
            eventType: "PlayerCommissioned",
            payload: { handle: locked!.handle, classKey: granted.key, shipName: granted.name, goalId: goal.id, recommissioned: true },
          });

          return {
            ship: { id: ship.id, classKey: ship.classKey, name: ship.name, active: ship.active, tier: granted.tier },
            fee,
            player: await playerStateFor(ctx.db, updated!),
          };
        });
      } catch (err) {
        rethrowConfig(err);
      }
    }),

  claimTier: playerProcedure
    .input(z.object({ goalId: z.string().min(1).max(64), tier: z.enum(["Bronze", "Silver", "Gold"]) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getGoalsCatalog(ctx.db, player.galaxyId);
        const progression = await getProgressionConfig(ctx.db, player.galaxyId);
        const goal = catalog.goals.find((g) => g.id === input.goalId);
        if (!goal) throw new TRPCError({ code: "NOT_FOUND", message: "No such goal" });
        const tier = goal.tiers.find((t) => t.name === (input.tier as GoalTierName));
        if (!tier) throw new TRPCError({ code: "NOT_FOUND", message: "No such tier" });
        const xpMultiplier = await getXpMultiplier(ctx.db, player.galaxyId);

        return await ctx.db.transaction(async (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0]) => {
          // Lock order: players FIRST, then player_goals — the same order
          // every goal-advancing action takes (lock player → dispatchGoalAction
          // upserts player_goals). The reverse order here deadlocked against
          // a concurrent trade/move advancing the same goal.
          const [locked] = await tx.select().from(players).where(eq(players.id, player.id)).for("update");
          const [row] = await tx
            .select()
            .from(playerGoals)
            .where(and(eq(playerGoals.playerId, player.id), eq(playerGoals.goalId, goal.id)))
            .for("update");
          const progress = row?.progress ?? 0;
          const claimed = ((row?.tiersClaimed as string[] | undefined) ?? []).slice();
          if (progress < tier.threshold) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Tier not reached yet" });
          if (claimed.includes(tier.name)) throw new TRPCError({ code: "CONFLICT", message: "Tier already claimed" });

          // THE one XP path (weight × season dial × XP booster) + the credit
          // booster on the payout — the reward is what the card promised.
          const now = new Date();
          const gain = applyXpGain(locked!, tier.rewards.xp, "goals", progression, xpMultiplier, now);
          const xpGain = gain.gained;
          const creditsGranted = boostCredits(tier.rewards.credits, locked!.boosters, now);
          await recordXpDaily(tx as never, {
            galaxyId: player.galaxyId,
            playerId: player.id,
            source: "goals",
            gained: xpGain,
          });
          const standing = { ...((locked!.standing ?? {}) as Record<string, number>) };
          for (const [faction, delta] of Object.entries(tier.rewards.standing ?? {})) {
            standing[faction] = Math.max(0, (standing[faction] ?? 0) + (delta ?? 0));
          }
          const cosmetics = { ...((locked!.cosmetics ?? {}) as Record<string, string[]>) };
          if (tier.rewards.title) {
            const titles = new Set(cosmetics.titles ?? []);
            titles.add(tier.rewards.title);
            cosmetics.titles = [...titles];
          }
          // `goalsCompleted` (gap #32): THE achiever number — it feeds the
          // Achiever leaderboard, the season-end Overachiever award
          // (CATEGORY_STATS.achiever) and the public profile. Nothing had
          // ever written it, so all three read a permanent zero. It counts
          // CLAIMED ladder tiers, not merely crossed thresholds: the claim
          // is the only moment v2 has a locked player row to write on (the
          // progress dispatcher runs before its callers' own stats update
          // and would be clobbered), and claiming is the visible act.
          const stats = { ...((locked!.stats ?? {}) as Record<string, number>) };
          stats.goalsCompleted = (stats.goalsCompleted ?? 0) + 1;
          const [updated] = await tx
            .update(players)
            .set({
              credits: locked!.credits + creditsGranted,
              xp: gain.xp,
              level: gain.level,
              standing,
              cosmetics,
              stats,
            })
            .where(eq(players.id, player.id))
            .returning();
          await recordCreditFlow(tx, { galaxyId: locked!.galaxyId, category: "goal_reward", amount: creditsGranted });

          // Trophy case: titles survive the season (prestige doctrine —
          // display-only), progress does not.
          if (tier.rewards.title) {
            const [user] = await tx.select().from(users).where(eq(users.id, ctx.auth.uid)).for("update");
            const lifetime = { ...((user?.lifetimeStats ?? {}) as Record<string, unknown>) };
            const awards = Array.isArray(lifetime.awards) ? [...(lifetime.awards as unknown[])] : [];
            awards.push({ id: `${player.galaxyId}:goal:${goal.id}:${tier.name}`, category: "goal", label: tier.rewards.title, seasonId: player.galaxyId });
            lifetime.awards = awards;
            await tx.update(users).set({ lifetimeStats: lifetime }).where(eq(users.id, ctx.auth.uid));
          }

          claimed.push(tier.name);
          await tx
            .insert(playerGoals)
            .values({ playerId: player.id, goalId: goal.id, progress, tiersClaimed: claimed })
            .onConflictDoUpdate({ target: [playerGoals.playerId, playerGoals.goalId], set: { tiersClaimed: claimed } });

          // Season insignia: the 4 role-flavored goals mint their epithet at
          // the GOLD claim (earn-only flex; idempotent — the tier-claim guard
          // above already blocks double claims, the unique index backstops).
          let insignia: { key: string; label: string; slot: string } | null = null;
          const insigniaKey = tier.name === "Gold" ? GOAL_GOLD_INSIGNIA[goal.id] : undefined;
          if (insigniaKey) {
            const grant = await grantInsignia(tx as never, {
              galaxyId: player.galaxyId,
              playerId: player.id,
              key: insigniaKey,
              grantedBy: "goal",
            });
            insignia = { key: insigniaKey, label: grant.label, slot: grant.slot };
          }

          // The brag (gap #25): v1 posted a public story for every tier
          // claim and v2 posted nothing, so nobody's progress was ever news.
          // Gold is a capstone and always posts; Bronze/Silver coalesce, so
          // clearing a backlog of ten claims costs the galaxy one line.
          await postBrag(tx, {
            galaxyId: player.galaxyId,
            playerId: player.id,
            eventType: "GoalTierClaimed",
            payload: {
              handle: locked!.handle,
              goalId: goal.id,
              goalTitle: goal.title,
              tier: tier.name,
              ...(insignia ? { epithet: insignia.label } : {}),
            },
            now: new Date(),
            always: tier.name === "Gold",
          });

          return { player: await playerStateFor(ctx.db, updated!), granted: { ...tier.rewards, credits: creditsGranted, xp: xpGain }, insignia };
        });
      } catch (err) {
        rethrowConfig(err);
      }
    }),
});

/** The stored streak row as the domain's StreakState (missing row = never played). */
function streakStateOf(row: typeof streaks.$inferSelect | undefined): StreakState {
  return {
    count: row?.current ?? 0,
    bestStreak: row?.longest ?? 0,
    lastActionDay: row?.lastActionDay ?? null,
    graceUsed: row?.graceUsed ?? false,
  };
}

export const streaksRouter = router({
  status: playerProcedure.query(async ({ ctx }) => {
    try {
      const config = await getStreaksConfig(ctx.db);
      const [row] = await ctx.db.select().from(streaks).where(eq(streaks.userId, ctx.auth.uid)).limit(1);
      const claimed = new Set((row?.milestonesClaimed as number[] | undefined) ?? []);
      const today = utcDay(new Date());
      // The stored row is only as fresh as the player's last turn-spend
      // (v2 evaluates lazily; v1 had a nightly sweep) — age it before we
      // answer, or a lapsed streak reads as if it were still running.
      const live = currentStreak(streakStateOf(row), today, config);
      const count = live.state.count;
      return {
        count,
        best: live.state.bestStreak,
        todayCounted: row?.lastActionDay === today,
        graceUsed: live.state.graceUsed,
        milestones: config.milestones.map((m) => ({
          day: m.day,
          label: m.label,
          credits: m.credits,
          xp: m.xp,
          turns: m.turns,
          reached: count >= m.day,
          claimed: claimed.has(m.day),
        })),
      };
    } catch (err) {
      rethrowConfig(err);
    }
  }),

  claim: playerProcedure
    .input(z.object({ day: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid); // rewards are seasonal
      try {
        const config = await getStreaksConfig(ctx.db);
        const progression = await getProgressionConfig(ctx.db, player.galaxyId);
        const milestone = config.milestones.find((m) => m.day === input.day);
        if (!milestone) throw new TRPCError({ code: "NOT_FOUND", message: "No such milestone" });
        const xpMultiplier = await getXpMultiplier(ctx.db, player.galaxyId);

        return await ctx.db.transaction(async (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0]) => {
          const [row] = await tx.select().from(streaks).where(eq(streaks.userId, ctx.auth.uid)).for("update");
          // Age the stored row first: a lapsed streak cannot fund a claim it
          // no longer supports (v1 closed this with a nightly sweep). Purely
          // read-side — the row itself is the write path's to reset.
          const live = currentStreak(streakStateOf(row), utcDay(new Date()), config);
          const count = live.state.count;
          const claimed = ((row?.milestonesClaimed as number[] | undefined) ?? []).slice();
          if (count < milestone.day) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: live.lapsed
                ? `Your streak lapsed — start a new one and reach ${milestone.day} days`
                : `Streak is ${count} days — reach ${milestone.day} first`,
            });
          }
          if (claimed.includes(milestone.day)) throw new TRPCError({ code: "CONFLICT", message: "Milestone already claimed" });

          const [locked] = await tx.select().from(players).where(eq(players.id, player.id)).for("update");
          const now = new Date();
          const gain = applyXpGain(locked!, milestone.xp, "goals", progression, xpMultiplier, now);
          const xpGain = gain.gained;
          const creditsGranted = boostCredits(milestone.credits, locked!.boosters, now);
          await recordXpDaily(tx as never, {
            galaxyId: player.galaxyId,
            playerId: player.id,
            source: "goals",
            gained: xpGain,
          });
          // streakMilestonesHit — the settings card's Milestones row (and the
          // lifetime rollup) read it; it was a read-only zero until here.
          const milestoneStats = { ...(locked!.stats as Record<string, number>) };
          milestoneStats.streakMilestonesHit = (milestoneStats.streakMilestonesHit ?? 0) + 1;
          const [updated] = await tx
            .update(players)
            .set({
              credits: locked!.credits + creditsGranted,
              xp: gain.xp,
              level: gain.level,
              turns: turnsAfterGrant(locked!.turns, milestone.turns, locked!.maxTurns),
              stats: milestoneStats,
            })
            .where(eq(players.id, player.id))
            .returning();
          await recordCreditFlow(tx, { galaxyId: locked!.galaxyId, category: "goal_reward", amount: creditsGranted });

          claimed.push(milestone.day);
          await tx.update(streaks).set({ milestonesClaimed: claimed }).where(eq(streaks.userId, ctx.auth.uid));

          // The brag (gap #25). A player who never opened the streaks card
          // can claim day 3, 7, 14 and 30 back to back — the same burst the
          // goals ladder has — so the same coalescing window applies. No
          // capstone exemption: the milestone catalog is config, and no day
          // in it is structurally "the last one".
          await postBrag(tx, {
            galaxyId: player.galaxyId,
            playerId: player.id,
            eventType: "StreakMilestoneReached",
            payload: { handle: locked!.handle, day: milestone.day, label: milestone.label },
            now: new Date(),
          });

          return { player: await playerStateFor(ctx.db, updated!), granted: { credits: creditsGranted, xp: xpGain, turns: milestone.turns } };
        });
      } catch (err) {
        rethrowConfig(err);
      }
    }),
});
