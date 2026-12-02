/**
 * Pin a season's progression curve to the SEASON, at creation.
 *
 * The 100-ladder (proposal 2026-08-15) tunes `divisor` per season so the level
 * cap lands near that season's finish line — which is what lets a 30-day
 * sprint and a 12-month grind share one content spine at different paces.
 *
 * THE LADDER COMES FROM CODE, NOT FROM THE GLOBAL ROW (2026-08-16 review,
 * finding 1). The global `progression` row on a live environment is the
 * original seed — `seedProgressionConfig` is onConflictDoNothing, so it never
 * evolves past the ladder it was born with. Basing the pin on it meant every
 * future season on staging/prod would have pinned a re-tuned copy of the OLD
 * 50-cap ladder: "the next season is the migration" would simply never have
 * happened, and the Tesseract (catalog gate L80) would have sat above the
 * pinned cap of 50 in every season, forever.
 *
 * So the split is doctrinal, per spec §4 ("the unlock table IS the design"):
 * - gates + curve.maxLevel — from DEFAULT_PROGRESSION_CONFIG. The content
 *   spine is code, identical in every season, migrated by deploy.
 * - weights, lossXpMultiplier, referenceXpPerDay — inherited from the
 *   resolved config (global row), because those are the operator's dials.
 * - divisor — derived from THIS season's shape.
 *
 * Pinning also ISOLATES seasons in flight: once a galaxy owns its row,
 * editing the global one cannot reach it. Changing a running season's divisor
 * silently re-levels every player (level is DERIVED from lifetime XP), so
 * that isolation is the point, not a side effect.
 */
import { and, desc, eq, gte, inArray, lt, ne, sql as dsql } from "drizzle-orm";
import {
  DEFAULT_PROGRESSION_CONFIG,
  EPIC_ACTIVE_WINDOW_DAYS,
  LADDER_MIN_DAYS,
  TURN_SPENDING_ACTIONS,
  epicScalingForSeason,
  measurePace,
  nextSeasonGates,
  planSeasonLadder,
  validateProgressionConfigForWrite,
  type MeasuredPace,
  type PaceSample,
  type ProgressionConfig,
  type SeasonLadderPlan,
} from "@bbs/domain";
import { gameLog, players, xpDaily, type Db } from "@bbs/db";
import { getProgressionConfig, setGameConfig, ConfigError } from "./config.js";

/** The scope string `getProgressionConfig` looks for before falling back. */
export const galaxyScope = (galaxyId: string): string => `galaxy:${galaxyId}`;

export interface PinSeasonProgressionInput {
  galaxyId: string;
  /** Season length. Null/undefined = open-ended; keeps the base window. */
  durationDays?: number | null;
  /** Expected play-rate when no `ladder` plan is given. Defaults to the base config's assumption. */
  referenceXpPerDay?: number;
  /**
   * #388: the ladder plan (`planSeasonLadder` over the previous season's
   * measured pace — what the console previewed). When given, its divisor,
   * rate and provenance are pinned verbatim.
   */
  ladder?: SeasonLadderPlan;
  updatedBy: string;
}

/**
 * Derive this season's curve and write it to `galaxy:<id>`.
 *
 * W4 (next-season ruleset, season-ruleset.ts): every season pinned from here
 * on also carries `tradeXpMode: "profit"` (#384), the straggler gates (#385),
 * `epicScaling` (#387) and a divisor that lands the cap at 80% of the season
 * for the measured median captain (#388). Rows pinned before this (the live
 * season) have none of these and keep today's behaviour.
 *
 * Returns the pinned config. Throws {@link ConfigError} if the derived curve
 * fails validation — a season that cannot complete its own ladder is a bug to
 * surface at creation, not eight weeks in. Callers run this BEFORE creating
 * the galaxy, so a failed pin leaves nothing half-made.
 */
export async function pinSeasonProgression(db: Db, input: PinSeasonProgressionInput): Promise<ProgressionConfig> {
  // The operator-dial base: weights and rate assumptions carry forward from
  // whatever the galaxy would have inherited. ONLY ConfigError (no row
  // seeded) falls back to the shipped defaults — a transient DB failure must
  // surface, not silently pin defaults over the operator's tuning
  // (2026-08-16 review, finding 6).
  let base: ProgressionConfig;
  try {
    base = await getProgressionConfig(db, input.galaxyId);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    base = DEFAULT_PROGRESSION_CONFIG;
  }

  // The spine is code (see header). Open-ended seasons plan against the
  // inherited window.
  const durationDays = input.durationDays && input.durationDays > 0 ? input.durationDays : base.targetCompletionWeeks * 7;
  const plan =
    input.ladder ??
    planSeasonLadder({ pace: null, durationDays, fallbackXpPerDay: input.referenceXpPerDay ?? base.referenceXpPerDay });

  const config: ProgressionConfig = {
    ...base,
    gates: nextSeasonGates(),
    referenceXpPerDay: plan.referenceXpPerDay,
    targetCompletionWeeks: plan.targetCompletionWeeks,
    curve: { divisor: plan.divisor, maxLevel: plan.maxLevel },
    seasonPinned: true,
    tradeXpMode: "profit",
    epicScaling: epicScalingForSeason(input.durationDays ?? null),
    ladder: plan.ladder,
  };

  const errors = validateProgressionConfigForWrite(config);
  if (errors.length > 0) {
    throw new ConfigError(`derived progression config for ${input.galaxyId} is invalid:\n${errors.join("\n")}`);
  }

  await setGameConfig(db, {
    scope: galaxyScope(input.galaxyId),
    key: "progression",
    value: config,
    updatedBy: input.updatedBy,
    changeNote: `season curve pinned at creation (${config.targetCompletionWeeks.toFixed(1)}wk @ ${plan.referenceXpPerDay} xp/day [${plan.ladder.source}] → divisor ${plan.divisor}, cap ≈ day ${plan.projectedCapDay})`,
  });
  return config;
}

const DAY_MS = 86_400_000;
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * #388 — the previous season's MEASURED pace: per captain, whole-season XP
 * (xp_daily) over turn-spending actions (game_log, the Pacing view's proxy)
 * and actions per seated calendar day; medians over captains who played.
 *
 * Source = the galaxy (other than `excludeGalaxyId`, with at least
 * LADDER_MIN_DAYS days of telemetry) with the most recent xp_daily day — the season just ended, or one still running. Only COMPLETED
 * UTC days count (today would drag every rate down). Null when no galaxy has
 * telemetry; the planner then falls back to the shipped 4,500/day.
 */
export async function measurePreviousSeasonPace(
  db: Db,
  opts: { excludeGalaxyId?: string; now?: Date } = {}
): Promise<MeasuredPace | null> {
  const today = startOfUtcDay(opts.now ?? new Date());
  const [latest] = await db
    .select({ galaxyId: xpDaily.galaxyId })
    .from(xpDaily)
    .where(and(lt(xpDaily.day, isoDay(today)), ...(opts.excludeGalaxyId ? [ne(xpDaily.galaxyId, opts.excludeGalaxyId)] : [])))
    .groupBy(xpDaily.galaxyId)
    // A source must have played for real: a week of telemetry at least
    // (scratch/test galaxies that lived an afternoon would be noise).
    .having(dsql`count(distinct ${xpDaily.day}) >= ${LADDER_MIN_DAYS}`)
    .orderBy(desc(dsql`max(${xpDaily.day})`))
    .limit(1);
  if (!latest) return null;
  const galaxyId = latest.galaxyId;

  const [roster, xpRows, actionRows] = await Promise.all([
    db
      .select({ playerId: players.id, joinedAt: players.joinedAt, leftAt: players.leftAt })
      .from(players)
      .where(eq(players.galaxyId, galaxyId)),
    db
      .select({
        playerId: xpDaily.playerId,
        gained: dsql<number>`sum(${xpDaily.gained})::bigint`,
        trade: dsql<number>`coalesce(sum(${xpDaily.gained}) filter (where ${xpDaily.source} = 'trade'), 0)::bigint`,
      })
      .from(xpDaily)
      .where(and(eq(xpDaily.galaxyId, galaxyId), lt(xpDaily.day, isoDay(today))))
      .groupBy(xpDaily.playerId),
    db
      .select({ playerId: gameLog.playerId, n: dsql<number>`count(*)::int` })
      .from(gameLog)
      .where(and(eq(gameLog.galaxyId, galaxyId), inArray(gameLog.action, [...TURN_SPENDING_ACTIONS]), lt(gameLog.at, today)))
      .groupBy(gameLog.playerId),
  ]);
  const xpBy = new Map<string, { xp: number; trade: number }>(
    xpRows.map((r: { playerId: string; gained: number; trade: number }) => [r.playerId, { xp: Number(r.gained), trade: Number(r.trade) }])
  );
  const actionsBy = new Map<string | null, number>(
    actionRows.map((r: { playerId: string | null; n: number }) => [r.playerId, Number(r.n)])
  );
  const samples: PaceSample[] = roster.map((p: { playerId: string; joinedAt: Date; leftAt: Date | null }) => {
    const from = startOfUtcDay(p.joinedAt);
    // A captain who left is measured up to (and including) their last day.
    const leftDay = p.leftAt ? new Date(startOfUtcDay(p.leftAt).getTime() + DAY_MS) : today;
    const to = leftDay < today ? leftDay : today;
    return {
      xp: xpBy.get(p.playerId)?.xp ?? 0,
      tradeXp: xpBy.get(p.playerId)?.trade ?? 0,
      actions: actionsBy.get(p.playerId) ?? 0,
      days: Math.max(0, Math.round((to.getTime() - from.getTime()) / DAY_MS)),
    };
  });
  return measurePace(galaxyId, samples);
}

/**
 * #387 — the live population an epic's PvP rungs scale against: captains in
 * the galaxy who earned any XP in the last {@link EPIC_ACTIVE_WINDOW_DAYS}
 * days (xp_daily — every played turn that matters lands there).
 */
export async function activeCaptainCount(db: Db, galaxyId: string, now = new Date()): Promise<number> {
  const since = new Date(startOfUtcDay(now).getTime() - EPIC_ACTIVE_WINDOW_DAYS * DAY_MS);
  const [row] = await db
    .select({ n: dsql<number>`count(distinct ${xpDaily.playerId})::int` })
    .from(xpDaily)
    .where(and(eq(xpDaily.galaxyId, galaxyId), gte(xpDaily.day, isoDay(since))));
  return Number(row?.n ?? 0);
}
