/**
 * Season lifecycle — leave, END (ceremony/war/rollups/corp-bank
 * distribution), and the worker's auto-end sweep for seasons whose planned
 * endAt has passed. Lives in @bbs/jobs so both the game service and the
 * WORKER can run it (the worker has no access to apps/game).
 */
import { and, eq, isNull, lte, sql as dsql } from "drizzle-orm";
import {
  auditLog,
  corps,
  corpMembers,
  fleetMembers,
  fleets,
  galaxies,
  gameLog,
  outboxEvents,
  players,
  seasons,
  seasonSummaries,
  users,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_FACTION_CONFIG,
  DEFAULT_SEASON_SCORING_CONFIG,
  compileSeasonCeremony,
  factionSideOf,
  legendRankOf,
  seasonScore,
  type FactionConfig,
} from "@bbs/domain";
import { getFactionConfig, getProgressionConfig, getSeasonScoringConfig } from "./config.js";
import { dominionTotals } from "./season-scoring.js";
import { releasePlayerPlanets } from "./planetRelease.js";
import { recordCreditFlow } from "./credit-ledger.js";
import { returnBondsOnLeave, settleBondsForSeasonEnd } from "./bank.js";

type PlayerRow = typeof players.$inferSelect;

interface WarResult {
  federation: number;
  pirate: number;
  winner: "federation" | "pirate" | null;
}

/** §6: per-season war score = Σ member deeds (members = side at ±500); weights are config. */
function computeWarScore(
  active: Array<{ alignment: number; stats: unknown }>,
  factions: FactionConfig = DEFAULT_FACTION_CONFIG
): WarResult {
  const weights = factions.warWeights;
  const scores = { federation: 0, pirate: 0 };
  for (const player of active) {
    const side = factionSideOf(player.alignment, factions);
    if (side === "neutral") continue;
    const stats = player.stats as Record<string, number>;
    const enemyKills = side === "federation" ? (stats.pirateKills ?? 0) : (stats.federationKills ?? 0);
    scores[side] +=
      enemyKills * weights.enemyNpcKill +
      (stats.enemyPortCaptures ?? 0) * weights.enemyPortCapture +
      (stats.factionMissions ?? 0) * weights.factionMission;
  }
  const winner = scores.federation === scores.pirate ? null : scores.federation > scores.pirate ? "federation" : "pirate";
  return { ...scores, winner };
}

export class SeasonError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "NO_SUCH_SEASON" | "BAD_STATE" | "LEADER_MUST_TRANSFER" | "EXISTS",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** v1 lifetime rollup keys (buildLifetimeRollup) — per-season counters that persist. */
export const ROLLUP_KEYS = [
  "kills",
  "deaths",
  "tradesCompleted",
  "sectorsExplored",
  "federationKills",
  "pirateKills",
  "bountiesCollected",
  "totalBountyCreditsEarned",
  // Gap #39: the public profile's career block is v1's twelve fields, and
  // four of them were never rolled up — three because the rollup list
  // predates their write paths (missions/goals), pvpWins/pvpLosses because
  // nothing wrote them at all until the settlement started (pvpSettlement).
  "missionsCompleted",
  "goalsCompleted",
  "pvpWins",
  "pvpLosses",
  // Stat loose ends (2026-08-29): these had readers (season-awards
  // planetsOwned category, the settings stats card) but no write sites
  // until claim/streak-claim/move started incrementing them.
  "planetsColonized",
  "distanceTraveled",
  "streakMilestonesHit",
  // #342: smuggling volume (the smuggler role + goals read it per season)
  // had a write site but never reached the career totals.
  "contrabandSold",
  // #582: PvE wins (pvpSettlement countNpcWin). pvpWins is PvP-only by
  // design, so a captain who fights NPCs had no win record at all.
  "npcWins",
] as const;

async function rollupAndLeave(tx: Tx, player: PlayerRow, now: Date): Promise<void> {
  const stats = player.stats as Record<string, number>;
  const [user] = await tx.select().from(users).where(eq(users.id, player.userId)).for("update");
  const lifetime = { ...((user?.lifetimeStats ?? {}) as Record<string, number>) };
  for (const key of ROLLUP_KEYS) lifetime[key] = (lifetime[key] ?? 0) + (stats[key] ?? 0);
  lifetime.creditsEarned = (lifetime.creditsEarned ?? 0) + player.credits + player.bankCredits;
  lifetime.seasonsPlayed = (lifetime.seasonsPlayed ?? 0) + 1;
  await tx.update(users).set({ lifetimeStats: lifetime }).where(eq(users.id, player.userId));
  await tx.update(players).set({ leftAt: now, corpId: null }).where(eq(players.id, player.id));
}

/**
 * Corp + fleet disentanglement on leave (memberships are season-scoped).
 * Exported as `detachPlayerSocial` for the admin season-state reset, which
 * needs the identical rules without the leave (repos/players.ts).
 */
async function detachSocial(tx: Tx, player: PlayerRow, opts: { force: boolean }): Promise<void> {
  const [fleetMembership] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, player.id)).limit(1);
  if (fleetMembership) {
    const [fleet] = await tx.select().from(fleets).where(eq(fleets.id, fleetMembership.fleetId)).limit(1);
    if (fleet?.leaderPlayerId === player.id) await tx.delete(fleets).where(eq(fleets.id, fleet.id));
    else await tx.delete(fleetMembers).where(eq(fleetMembers.playerId, player.id));
  }
  if (!player.corpId) return;
  const [membership] = await tx
    .select()
    .from(corpMembers)
    .where(and(eq(corpMembers.corpId, player.corpId), eq(corpMembers.playerId, player.id)))
    .limit(1);
  if (!membership) return;
  if (membership.role === "leader") {
    const [count] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(corpMembers)
      .where(eq(corpMembers.corpId, player.corpId));
    if ((count?.n ?? 0) > 1 && !opts.force) {
      throw new SeasonError("LEADER_MUST_TRANSFER", "Transfer corp leadership before leaving the season");
    }
    // Dissolving: the cascade removes corp_members/invites/fleets, but
    // players.corpId is a denormalized column with no FK — every member must
    // be cut loose here or they are wedged on a dead corp (ALREADY_IN_CORP,
    // FK failures on corp-keyed writes). Same sync removeMember does.
    await tx.update(players).set({ corpId: null }).where(eq(players.corpId, player.corpId));
    const [gone] = await tx.delete(corps).where(eq(corps.id, player.corpId)).returning(); // cascade removes members/invites
    // Ledger (#332): a dissolved corp's bank burns (season end zeroes it first — it was distributed).
    if (gone) await recordCreditFlow(tx, { galaxyId: gone.galaxyId, category: "corp_dissolved", amount: gone.bankCredits });
  } else {
    await tx.delete(corpMembers).where(and(eq(corpMembers.corpId, player.corpId), eq(corpMembers.playerId, player.id)));
  }
}

/** See detachSocial — the admin reset runs the same rules without leaving. */
export const detachPlayerSocial = detachSocial;

/**
 * Leave an active season. `force` skips the leader-must-transfer guard and
 * dissolves the corp instead — season end's own semantics, borrowed by the
 * operator's `admin.players.forceLeave` for a captain who is wedged AND
 * holds a corp nobody can hand over. Player-facing leaves never force.
 */
export async function leaveSeason(db: Db, input: { playerId: string; now?: Date; force?: boolean }): Promise<void> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new SeasonError("NOT_IN_GALAXY", "Not in an active season");
    await detachSocial(tx, player, { force: input.force ?? false });
    // A departed captain can never act on a deed again — release every
    // planet back to the wild (THE shared release; the admin reset runs it too).
    await releasePlayerPlanets(tx, player.id);
    // #382: locked bond principal comes home before the rollup counts the bank.
    const bondPrincipal = await returnBondsOnLeave(tx, player.id, now);
    await rollupAndLeave(tx, { ...player, bankCredits: player.bankCredits + bondPrincipal }, now);
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PlayerLeftSeason",
      payload: {},
    });
  });
}


export interface SeasonStanding {
  playerId: string;
  handle: string;
  score: number;
  xp: number;
  credits: number;
}

/**
 * THE season score (#386, domain seasonScore): xp×10 + total credits/1000 +
 * kills×500 + Dominion. `dominion` is 0 unless the galaxy's pinned rules
 * count Dominion — at 0 this is exactly the v1-ish podium formula an
 * unpinned (live) galaxy has always used.
 */
function scoreOf(player: PlayerRow, dominion = 0): number {
  const stats = player.stats as Record<string, number>;
  return seasonScore({ xp: player.xp, netWorth: player.credits + player.bankCredits, kills: stats.kills ?? 0, dominion });
}

export async function endSeason(
  db: Db,
  input: { adminUserId: string; seasonId: string; now?: Date }
): Promise<{ standings: SeasonStanding[] }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [season] = await tx.select().from(seasons).where(eq(seasons.id, input.seasonId)).for("update");
    if (!season) throw new SeasonError("NO_SUCH_SEASON", "No such season");
    if (season.status !== "active") throw new SeasonError("BAD_STATE", `Season is ${season.status}`);
    const galaxyId = season.galaxyId!;

    // Bank spec §5 ②: every outstanding bond settles (principal + accrued,
    // pool-capped yield) BEFORE standings, and the pool's residual burns.
    await settleBondsForSeasonEnd(tx, galaxyId, now);

    const active = await tx
      .select()
      .from(players)
      .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)))
      .for("update");
    // Next-season rules (#386/#389/#391) — pinned per galaxy at creation. An
    // unpinned galaxy reads every flag OFF: classic podium, classic awards.
    const scoring = await getSeasonScoringConfig(tx as unknown as Db, galaxyId).catch(() => DEFAULT_SEASON_SCORING_CONFIG);
    const dominionOf = new Map<string, number>();
    if (scoring.dominionCounts) {
      const totals = await dominionTotals(tx as unknown as Db, galaxyId, { recentWindowDays: scoring.dominion.recentWindowDays, now });
      for (const [playerId, t] of totals) dominionOf.set(playerId, t.season);
    }
    const standings: SeasonStanding[] = active
      .map((p) => ({ playerId: p.id, handle: p.handle, score: scoreOf(p, dominionOf.get(p.id) ?? 0), xp: p.xp, credits: p.credits + p.bankCredits }))
      .sort((a, b) => b.score - a.score);

    // A5 (decided, rides S1): corp banks auto-distribute pro-rata at season
    // end — no silent wipe. Standings are already computed, so distribution
    // can't be gamed by a last-second bank dump.
    const corpRows = await tx.select().from(corps).where(eq(corps.galaxyId, galaxyId)).for("update");
    const shares = new Map<string, number>();
    for (const corp of corpRows) {
      if (corp.bankCredits <= 0) continue;
      const members = await tx.select().from(corpMembers).where(eq(corpMembers.corpId, corp.id));
      if (members.length === 0) continue;
      const share = Math.floor(corp.bankCredits / members.length);
      for (const member of members) shares.set(member.playerId, (shares.get(member.playerId) ?? 0) + share);
    }
    // ledger-exempt: the banks were just distributed to members (transfer) —
    // zeroed so the dissolution below does not also record them as burned.
    await tx.update(corps).set({ bankCredits: 0 }).where(eq(corps.galaxyId, galaxyId));
    for (const [playerId, share] of shares) {
      // ledger-exempt: season-end corp banks distribute to members (transfer).
      await tx
        .update(players)
        .set({ credits: dsql`${players.credits} + ${share}` })
        .where(eq(players.id, playerId));
    }

    for (const player of active) {
      await detachSocial(tx, player, { force: true }); // season end dissolves everything
      const distributed = shares.get(player.id) ?? 0;
      await rollupAndLeave(tx, { ...player, credits: player.credits + distributed }, now);
    }
    await tx.delete(corps).where(eq(corps.galaxyId, galaxyId)); // any leaderless leftovers
    await tx.update(seasons).set({ status: "ended", endAt: now }).where(eq(seasons.id, season.id));
    await tx.update(galaxies).set({ status: "archived" }).where(eq(galaxies.id, galaxyId));

    // Faction war (spec §6): name the winner; campaign medal (STRICTLY
    // cosmetic) to members with earned standing.
    const factionConfig = await getFactionConfig(tx as unknown as Db, galaxyId).catch(() => DEFAULT_FACTION_CONFIG);
    const war = computeWarScore(active, factionConfig);
    if (war.winner) {
      for (const player of active) {
        if (factionSideOf(player.alignment, factionConfig) !== war.winner) continue;
        const standing = ((player.standing ?? {}) as Record<string, number>)[war.winner] ?? 0;
        if (standing < factionConfig.memberStanding) continue;
        const [user] = await tx.select().from(users).where(eq(users.id, player.userId)).for("update");
        const lifetime = { ...((user?.lifetimeStats ?? {}) as Record<string, unknown>) };
        const awards = Array.isArray(lifetime.awards) ? [...(lifetime.awards as unknown[])] : [];
        awards.push({ id: `${season.id}:campaign:${war.winner}`, category: "campaign", faction: war.winner, seasonId: season.id });
        lifetime.awards = awards;
        await tx.update(users).set({ lifetimeStats: lifetime }).where(eq(users.id, player.userId));
      }
    }

    // Log-derived end-game stats (missions follow-up): the game log already
    // recorded every action — aggregate the three ceremony dimensions the
    // stat counters never tracked. One GROUP BY over indexed rows.
    const LOG_CATEGORY_ACTIONS: Record<string, string[]> = {
      travels: ["nav.move", "nav.warp", "nav.wormhole"],
      trades: ["trade.buy", "trade.sell"],
      sieges: ["capture.attack"],
    };
    const logRows = await tx
      .select({ playerId: gameLog.playerId, action: gameLog.action, n: dsql<number>`count(*)::int` })
      .from(gameLog)
      .where(eq(gameLog.galaxyId, galaxyId))
      .groupBy(gameLog.playerId, gameLog.action);
    const logStatsByPlayer = new Map<string, { travels: number; trades: number; sieges: number }>();
    for (const row of logRows) {
      if (!row.playerId) continue;
      const entry = logStatsByPlayer.get(row.playerId) ?? { travels: 0, trades: 0, sieges: 0 };
      for (const [dim, actions] of Object.entries(LOG_CATEGORY_ACTIONS)) {
        if (actions.includes(row.action)) entry[dim as keyof typeof entry] += row.n;
      }
      logStatsByPlayer.set(row.playerId, entry);
    }

    // #389 Legend Leader reads the Legend rank off the galaxy's own curve
    // (the ONE rank function). Only resolved when the award is on.
    const legendProgression = scoring.economyAwards
      ? await getProgressionConfig(tx as unknown as Db, galaxyId).catch(() => null)
      : null;

    // Season-end ceremony (meta-social spec §5): compile the summary, hand
    // out the category + podium + Corp Champion medals (cosmetic — the
    // trophy case only), announce the awards on the public channel.
    const ceremony = compileSeasonCeremony({
      seasonName: season.name,
      players: active.map((p) => ({
        playerId: p.id,
        handle: p.handle,
        corpId: p.corpId,
        xp: p.xp,
        credits: p.credits,
        bankCredits: p.bankCredits,
        stats: p.stats as Record<string, number>,
        ...(logStatsByPlayer.has(p.id) ? { logStats: logStatsByPlayer.get(p.id)! } : {}),
        ...(scoring.dominionCounts ? { dominion: dominionOf.get(p.id) ?? 0 } : {}),
        ...(legendProgression ? { legendRank: legendRankOf(p.xp, legendProgression) } : {}),
      })),
      standings,
      warWinner: war.winner,
      // Classic ceremony unless the galaxy pinned the next-season rules.
      ...(scoring.dominionCounts || scoring.economyAwards
        ? {
            rules: {
              dominionCounts: scoring.dominionCounts,
              economyAwards: scoring.economyAwards,
              levyByCorp: new Map(corpRows.map((c) => [c.id, c.levyCollected])),
            },
          }
        : {}),
    });
    const byPlayerId = new Map(active.map((p) => [p.id, p]));
    for (const [playerId, medals] of ceremony.medals) {
      const player = byPlayerId.get(playerId);
      if (!player) continue;
      const [user] = await tx.select().from(users).where(eq(users.id, player.userId)).for("update");
      const lifetime = { ...((user?.lifetimeStats ?? {}) as Record<string, unknown>) };
      const awards = Array.isArray(lifetime.awards) ? [...(lifetime.awards as unknown[])] : [];
      for (const medal of medals) {
        awards.push({ id: `${season.id}:${medal.category}`, category: medal.category, label: medal.label, icon: medal.icon, seasonId: season.id });
      }
      lifetime.awards = awards;
      await tx.update(users).set({ lifetimeStats: lifetime }).where(eq(users.id, player.userId));
    }
    await tx.insert(seasonSummaries).values({
      seasonId: season.id,
      galaxyId,
      name: season.name,
      headline: ceremony.headline,
      categoryWinners: ceremony.categoryWinners,
      topBoard: ceremony.topBoard,
      war,
      playerCount: active.length,
      endedAt: now,
    });
    if (ceremony.categoryWinners.length > 0) {
      await tx.insert(outboxEvents).values({
        galaxyId,
        playerId: null,
        eventType: "SeasonAwardsGranted",
        payload: { seasonId: season.id, headline: ceremony.headline, winners: ceremony.categoryWinners },
      });
    }

    await tx.insert(outboxEvents).values({
      galaxyId,
      playerId: null,
      eventType: "SeasonEnded",
      payload: { seasonId: season.id, standings: standings.slice(0, 25), war },
    });
    await tx.insert(auditLog).values({
      actorUserId: input.adminUserId,
      action: "season.end",
      targetKind: "season",
      targetId: season.id,
      after: { players: active.length, winner: standings[0]?.handle ?? null },
    });
    return { standings };
  });
}


/**
 * Auto-end (season ops): seasons whose planned endAt has passed get the
 * FULL endSeason treatment (ceremony, medals, corp banks, rollups) — the
 * worker calls this every tick. One at a time; a failure logs and moves on
 * so one broken season can't wedge the sweep.
 */
export async function endDueSeasons(
  db: Db,
  now = new Date(),
  onError?: (seasonId: string, err: unknown) => void
): Promise<{ ended: string[] }> {
  const due = await db
    .select({ id: seasons.id })
    .from(seasons)
    .where(and(eq(seasons.status, "active"), lte(seasons.endAt, now)));
  const ended: string[] = [];
  for (const row of due) {
    try {
      await endSeason(db, { adminUserId: "worker-auto", seasonId: row.id, now });
      ended.push(row.id);
    } catch (err) {
      onError?.(row.id, err);
    }
  }
  return { ended };
}
