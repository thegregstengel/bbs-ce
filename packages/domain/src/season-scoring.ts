/**
 * Season scoring — Dominion (#390/#391/#392), the one season score (#386)
 * and the economy awards (#389). PURE.
 *
 * ── Dominion ("control the galaxy") ──────────────────────────────────────
 * Every 4h world tick, each captain ACCRUES points for the developed ground
 * they hold right now:
 *   - each port their corp holds that they are credited with (the capturer
 *     while still a member, else the corp leader — @bbs/jobs attributes it),
 *   - each owned planet, weighted by its total structure levels (a bare rock
 *     scores 0 — claim-spam earns nothing),
 *   - each starbase on top.
 * Corp Dominion = the sum of its current members'. Hidden planets (#338)
 * score like any other — boards only ever show totals, never sectors.
 *
 * ── Next-season rules (pinned at creation) ───────────────────────────────
 * The Dominion preview (accrual and boards) runs on every galaxy; the Galactic
 * Dominion award, countdown stories, single season score, and three economy
 * awards apply only to a season whose stored `season_scoring` row says so.
 * pinSeasonProgression pattern), so a galaxy without it — the live one —
 * keeps today's podium, overall board and award set bit-for-bit.
 */

export interface DominionWeights {
  /** Points per tick for each held port credited to the captain. */
  pointsPerPort: number;
  /** Points per tick per planet STRUCTURE LEVEL (levels go to 8 per structure). */
  pointsPerStructureLevel: number;
  /** Points per tick for each starbase (on top of its structure levels). */
  pointsPerStarbase: number;
  /** The "recent" board's window, in days (decided: 30). */
  recentWindowDays: number;
}

export interface SeasonScoringConfig {
  dominion: DominionWeights;
  /**
   * Dominion COUNTS this season: the Galactic Dominion awards at season end,
   * the last-days countdown stories, and Dominion points inside the one
   * season score. False = preview only (boards + accrual).
   */
  dominionCounts: boolean;
  /**
   * #386: the overall board AND the podium both rank by {@link seasonScore}.
   * False = today's split (overall board = raw XP; podium = the legacy
   * formula without Dominion).
   */
  unifiedScore: boolean;
  /** #389: Legend Leader, Protection Racket, Colonist join the award set. */
  economyAwards: boolean;
  /** #392: countdown stories run in the final N days (decided: 7). */
  countdownStoryDays: number;
}

/**
 * Shipped defaults. Every rule flag is OFF — that is what a galaxy with no
 * stored row (the live season) gets. Weights are sized against the live
 * economy (2026-10-06 snapshot: top XP ≈ 3M → xp×10 ≈ 30M): a solid empire —
 * 5 ports, 10 planets at ~25 levels, a starbase — makes ≈ 9.5k/tick ≈ 6.8M
 * over a 120-day season. It matters on the podium without drowning XP.
 */
export const DEFAULT_SEASON_SCORING_CONFIG: SeasonScoringConfig = {
  dominion: {
    pointsPerPort: 500,
    pointsPerStructureLevel: 20,
    pointsPerStarbase: 1_000,
    recentWindowDays: 30,
  },
  dominionCounts: false,
  unifiedScore: false,
  economyAwards: false,
  countdownStoryDays: 7,
};

/** What createSeason pins onto every NEW season (W4: next season only). */
export const NEXT_SEASON_SCORING_RULES = {
  dominionCounts: true,
  unifiedScore: true,
  economyAwards: true,
} as const satisfies Partial<SeasonScoringConfig>;

/** Merge-on-load: a stored row may be partial (and `dominion` partial within it). */
export function mergeStoredSeasonScoringConfig(stored: Partial<SeasonScoringConfig> | null | undefined): SeasonScoringConfig {
  const s = (stored ?? {}) as Partial<SeasonScoringConfig>;
  return {
    ...DEFAULT_SEASON_SCORING_CONFIG,
    ...s,
    dominion: { ...DEFAULT_SEASON_SCORING_CONFIG.dominion, ...(s.dominion ?? {}) },
  };
}

export function validateSeasonScoringConfig(config: SeasonScoringConfig): string[] {
  const errors: string[] = [];
  const d = config.dominion;
  if (!d || typeof d !== "object") return ["dominion must be an object"];
  const nonNegInt = (v: unknown, name: string, max: number) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) errors.push(`${name} must be an integer 0–${max}, got ${String(v)}`);
  };
  nonNegInt(d.pointsPerPort, "dominion.pointsPerPort", 1_000_000);
  nonNegInt(d.pointsPerStructureLevel, "dominion.pointsPerStructureLevel", 1_000_000);
  nonNegInt(d.pointsPerStarbase, "dominion.pointsPerStarbase", 1_000_000);
  if (typeof d.recentWindowDays !== "number" || !Number.isInteger(d.recentWindowDays) || d.recentWindowDays < 1 || d.recentWindowDays > 365) {
    errors.push(`dominion.recentWindowDays must be an integer 1–365, got ${String(d.recentWindowDays)}`);
  }
  for (const flag of ["dominionCounts", "unifiedScore", "economyAwards"] as const) {
    if (typeof config[flag] !== "boolean") errors.push(`${flag} must be a boolean`);
  }
  if (
    typeof config.countdownStoryDays !== "number" ||
    !Number.isInteger(config.countdownStoryDays) ||
    config.countdownStoryDays < 0 ||
    config.countdownStoryDays > 60
  ) {
    errors.push(`countdownStoryDays must be an integer 0–60 (0 = off), got ${String(config.countdownStoryDays)}`);
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Dominion accrual
// ---------------------------------------------------------------------------

export interface DominionHoldings {
  ports: number;
  /** Planets owned (any development — bare rocks count here but score 0). */
  planets: number;
  /** Σ structure levels across those planets. */
  structureLevels: number;
  starbases: number;
}

/** Σ of a planet's structure levels (non-numeric / negative entries ignored). */
export function structureLevelsOf(structures: Record<string, unknown> | null | undefined): number {
  let total = 0;
  for (const v of Object.values(structures ?? {})) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) total += Math.floor(v);
  }
  return total;
}

/** THE per-tick Dominion accrual for one captain's holdings. */
export function dominionPointsFor(holdings: DominionHoldings, weights: DominionWeights): number {
  return (
    Math.max(0, holdings.ports) * weights.pointsPerPort +
    Math.max(0, holdings.structureLevels) * weights.pointsPerStructureLevel +
    Math.max(0, holdings.starbases) * weights.pointsPerStarbase
  );
}

/**
 * Who a held port's Dominion is credited to: the captain who captured it
 * while they are still a member of the holding corp, else the corp's
 * leader. Null when neither is a current member (nobody accrues it).
 */
export function dominionPortCreditee(input: {
  capturedByPlayerId: string | null;
  leaderPlayerId: string | null;
  /** Current (active) members of the holding corp. */
  members: ReadonlySet<string>;
}): string | null {
  if (input.capturedByPlayerId && input.members.has(input.capturedByPlayerId)) return input.capturedByPlayerId;
  if (input.leaderPlayerId && input.members.has(input.leaderPlayerId)) return input.leaderPlayerId;
  return null;
}

// ---------------------------------------------------------------------------
// #386 — THE one season score
// ---------------------------------------------------------------------------

export interface SeasonScoreInput {
  xp: number;
  /** Wallet + bank. */
  netWorth: number;
  kills: number;
  /** Season Dominion total (pass 0 when Dominion does not count). */
  dominion: number;
}

/**
 * xp×10 + credits/1000 + kills×500 + Dominion points. With `dominion: 0` it
 * is EXACTLY the legacy podium formula (seasonEnd's v1-ish scoreOf), which
 * is how a galaxy without the pinned rules keeps its podium bit-identical.
 */
export function seasonScore(input: SeasonScoreInput): number {
  return input.xp * 10 + Math.floor(Math.max(0, input.netWorth) / 1000) + Math.max(0, input.kills) * 500 + Math.max(0, input.dominion);
}

// ---------------------------------------------------------------------------
// #392 — countdown stories
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/**
 * The countdown-story slot due now, or null. One story per whole day left
 * inside the final `countdownStoryDays` days: slot key `dominion_<daysLeft>`
 * where daysLeft = ceil(remaining / 1 day). The caller claims the key in
 * season_warnings (exactly-once), so a re-run inside the same day is a no-op.
 */
export function dominionStorySlot(input: { endAt: Date; now: Date; countdownStoryDays: number }): { key: string; daysLeft: number } | null {
  const remaining = input.endAt.getTime() - input.now.getTime();
  if (remaining <= 0 || input.countdownStoryDays <= 0) return null;
  const daysLeft = Math.ceil(remaining / DAY_MS);
  if (daysLeft > input.countdownStoryDays) return null;
  return { key: `dominion_${daysLeft}`, daysLeft };
}

export interface DominionStanding {
  id: string;
  name: string;
  points: number;
}

/** "Corp A leads Dominion by N" — the leader + margin over the runner-up (null = nobody scored). */
export function dominionLead(standings: readonly DominionStanding[]): { leader: DominionStanding; runnerUp: DominionStanding | null; margin: number } | null {
  const sorted = [...standings].filter((s) => s.points > 0).sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  const leader = sorted[0];
  if (!leader) return null;
  const runnerUp = sorted[1] ?? null;
  return { leader, runnerUp, margin: leader.points - (runnerUp?.points ?? 0) };
}
