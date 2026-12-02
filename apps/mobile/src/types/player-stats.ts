import { getLevelName, getLevelColor } from '../utils/playerRanks';
import type { PrestigeResult } from '../constants/prestigeTiers';

export interface PlayerStatsData {
  // Identity (always)
  playerId: string;
  displayName: string;
  level: number;
  rankName: string;
  rankColor: string;
  faction: string;
  alignmentScore?: number;
  corpName?: string;

  // Combat (public)
  kills: number;
  deaths: number;
  kdRatio: string;
  /**
   * #582 — this season's wins split by opponent. `kills` counts PvE and PvP
   * together; `pvpWins` alone (the career block's old only "wins" number)
   * read 0 for a captain whose fights were all against NPCs. Undefined =
   * the source doesn't carry it (season records, older servers) — hidden.
   */
  pvpWins?: number;
  npcWins?: number;

  // Engagement (public)
  missionsCompleted: number;
  goalsCompleted: number;
  bestStreak: number;

  // Economy (self-only, optional)
  credits?: number;
  tradesCompleted?: number;
  bountiesCollected?: number;
  totalBountyCreditsEarned?: number;

  // Exploration & Territory (self-only, optional)
  sectorsExplored?: number;
  distanceTraveled?: number;
  planetsClaimed?: number;
  planetsOwned?: number;
  tradingPostsOwned?: number;

  // Streak (self-only, optional)
  currentStreak?: number;
  streakMilestonesHit?: number;

  // Season (self-only, optional)
  seasonName?: string;
  timePlayedMinutes?: number;
  /** Cross-season: how many seasons this account has finished. */
  seasonsPlayed?: number;

  /**
   * Cross-season career totals (#1059) — persist across season resets.
   * The twelve fields v1 published, on the pg key names: `pvpWins` /
   * `pvpLosses` are what the server writes and what the domain's
   * LIFETIME_TITLES reads (v1 called them pvpVictories/pvpDefeats; keeping
   * the v1 spelling here would have been a second name for one number).
   */
  lifetimeStats?: {
    kills: number;
    deaths: number;
    creditsEarned: number;
    missionsCompleted: number;
    goalsCompleted: number;
    bountiesCollected: number;
    pvpWins: number;
    pvpLosses: number;
    /** #582 — fights won against NPCs, all seasons. Optional: additive field. */
    npcWins?: number;
    federationKills: number;
    pirateKills: number;
    tradesCompleted: number;
    sectorsExplored: number;
  };

  // #1255 cosmetic cross-season prestige tier + lifetime titles. Server-computed
  // (getProfile / getPublicProfile). Display only — NEVER a gameplay stat.
  prestige?: PrestigeResult;

  // Meta-social §6 derived season roles (pg only) — display tiers; the perks
  // live server-side at their consumption sites.
  roles?: Array<{ branch: string; tier: number }>;

  // W1b identity (pg only, server-derived, cosmetic): Legend rank past the
  // level cap (#348), milestone badges (#347), and — self only — the
  // rewards waiting at the next milestone level.
  paragon?: number;
  milestoneBadges?: Array<{ key: string; label: string; icon: string; level: number }>;
  nextMilestone?: { level: number; rewards: Array<{ level: number; kind: string; key: string; label: string }> } | null;

  // Season insignia (pg only) — earn-only, season-scoped flex. Burns with
  // the season, unlike the cross-season prestige titles above — EXCEPT rows
  // flagged permanent (founder tier), which re-mint every season forever.
  insignia?: Array<{ key: string; slot: string; label: string; grantedAt: string; permanent?: boolean }>;

  source: 'live' | 'season-record' | 'public-profile';
}

function formatKD(kills: number, deaths: number): string {
  if (deaths === 0) return kills > 0 ? kills.toFixed(1) : '0.0';
  return (kills / deaths).toFixed(1);
}

/**
 * Normalize a public profile API response into PlayerStatsData
 */
export function normalizePublicProfile(apiResponse: any): PlayerStatsData {
  const level = apiResponse.level || 1;
  return {
    playerId: apiResponse.playerId,
    displayName: apiResponse.displayName || 'Unknown Captain',
    level,
    // Server-resolved track title (#346) wins; the domain ladder is the fallback.
    rankName: getLevelName(level, apiResponse.alignmentScore, apiResponse.rankTitle),
    rankColor: getLevelColor(level),
    paragon: apiResponse.paragon ?? 0,
    milestoneBadges: apiResponse.milestoneBadges,
    faction: apiResponse.faction || 'Neutral',
    alignmentScore: apiResponse.alignmentScore,
    corpName: apiResponse.corpName,
    kills: apiResponse.kills || 0,
    deaths: apiResponse.deaths || 0,
    kdRatio: formatKD(apiResponse.kills || 0, apiResponse.deaths || 0),
    pvpWins: apiResponse.pvpWins,
    npcWins: apiResponse.npcWins,
    missionsCompleted: apiResponse.missionsCompleted || 0,
    goalsCompleted: apiResponse.goalsCompleted || 0,
    bestStreak: apiResponse.bestStreak || 0,
    seasonsPlayed: apiResponse.seasonsPlayed,
    lifetimeStats: apiResponse.lifetimeStats,
    prestige: apiResponse.prestige, // #1255 cosmetic prestige (server-computed)
    roles: apiResponse.roles, // meta-social §6 derived roles (pg)
    insignia: apiResponse.insignia, // season insignia (pg) — earn-only flex
    source: 'public-profile',
  };
}

/**
 * Normalize the current player's live profile data into PlayerStatsData
 */
export function normalizeSelfProfile(
  playerProfile: any,
  streakData?: { count: number; bestStreak: number; milestonesHit?: number },
  corpName?: string,
): PlayerStatsData {
  const level = playerProfile.level || 1;
  const stats = playerProfile.stats || {};
  return {
    playerId: playerProfile.playerId,
    displayName: playerProfile.displayName || 'Unknown Captain',
    level,
    rankName: getLevelName(level, playerProfile.alignmentScore, playerProfile.identity?.rankTitle),
    rankColor: getLevelColor(level),
    paragon: playerProfile.identity?.paragon?.rank ?? 0,
    milestoneBadges: playerProfile.identity?.badges,
    nextMilestone: playerProfile.identity?.nextMilestone ?? null,
    faction: playerProfile.faction || 'Neutral',
    alignmentScore: playerProfile.alignmentScore,
    corpName,
    kills: stats.kills || 0,
    deaths: stats.deaths || 0,
    kdRatio: formatKD(stats.kills || 0, stats.deaths || 0),
    pvpWins: stats.pvpWins,
    npcWins: stats.npcWins,
    missionsCompleted: stats.missionsCompleted || 0,
    goalsCompleted: stats.goalsCompleted || 0,
    bestStreak: streakData?.bestStreak || playerProfile.streak?.bestStreak || 0,
    credits: playerProfile.credits,
    tradesCompleted: stats.tradesCompleted,
    bountiesCollected: stats.bountiesCollected,
    totalBountyCreditsEarned: stats.totalBountyCreditsEarned,
    sectorsExplored: stats.sectorsExplored,
    distanceTraveled: stats.distanceTraveled,
    planetsClaimed: stats.planetsColonized,
    currentStreak: streakData?.count || playerProfile.streak?.count,
    streakMilestonesHit: streakData?.milestonesHit || stats.streakMilestonesHit,
    // 0 = "untracked" (the pg backend can't account for session time), and
    // undefined hides the row — "Time Played 0m" was a lie either way.
    timePlayedMinutes: stats.timePlayedMinutes || undefined,
    lifetimeStats: playerProfile.lifetimeStats, // #1059 cross-season career totals
    prestige: playerProfile.prestige, // #1255 cosmetic prestige (server-computed)
    source: 'live',
  };
}

/**
 * Normalize a season-end record into PlayerStatsData
 */
export function normalizeSeasonRecord(
  record: any,
  seasonName: string,
): PlayerStatsData {
  const stats = record.finalStats || record.stats || record;
  const level = stats.level || 1;
  return {
    playerId: record.playerId || '',
    displayName: record.displayName || 'Unknown Captain',
    level,
    rankName: getLevelName(level, stats.alignmentScore),
    rankColor: getLevelColor(level),
    faction: record.faction || stats.faction || 'Neutral',
    alignmentScore: stats.alignmentScore,
    kills: stats.kills || 0,
    deaths: stats.deaths || 0,
    kdRatio: formatKD(stats.kills || 0, stats.deaths || 0),
    missionsCompleted: stats.missionsCompleted || 0,
    goalsCompleted: stats.goalsCompleted || 0,
    bestStreak: stats.bestStreak || 0,
    credits: stats.credits || stats.creditsEarned,
    tradesCompleted: stats.tradesCompleted,
    bountiesCollected: stats.bountiesCollected,
    totalBountyCreditsEarned: stats.totalBountyCreditsEarned,
    sectorsExplored: stats.sectorsExplored || stats.sectorsVisited,
    distanceTraveled: stats.distanceTraveled,
    planetsClaimed: stats.planetsColonized || stats.planetsOwned,
    seasonName,
    timePlayedMinutes: stats.timePlayedMinutes,
    source: 'season-record',
  };
}
