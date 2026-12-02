/**
 * Retention & outcomes reports (#333) — the read side behind the console's
 * "Retention & outcomes" page. Read-only aggregates over tables that already
 * exist; nothing here writes.
 *
 * Sources, and why:
 * - game_log (every successful player mutation, never pruned) answers
 *   "was this captain active that day" and "has anyone ever used X" —
 *   it survives state changes that the live tables forget (a port that was
 *   captured and lost, a hull that was bought and sold).
 * - live tables (planets, ports, merc_contracts, fleets, …) answer "what is
 *   true right now".
 * - outbox PortReverted — the only record of a delinquency revert (a tick,
 *   not a player mutation, so no game_log row). Feed retention prunes it at
 *   FEED_RETENTION_DAYS, so that count is a rolling window, labelled as such.
 * - npc_encounter_daily — the encounter telemetry written at contact time.
 *
 * A galaxy IS a season, so every report is per galaxy = cohort by season.
 */
import { and, count, eq, gte, inArray, isNotNull, sql as dsql } from "drizzle-orm";
import {
  fleets,
  gameLog,
  mercContracts,
  npcEncounterDaily,
  outboxEvents,
  players,
  ports,
  type Db,
} from "@bbs/db";
import {
  FEED_RETENTION_DAYS,
  NPC_ENCOUNTER_OUTCOMES,
  NPC_ENCOUNTER_RESOLUTIONS,
  type NpcEncounterOutcome,
} from "@bbs/domain";
import { getShipCatalog } from "./config.js";

// ---------------------------------------------------------------------------
// 1. Retention cohort
// ---------------------------------------------------------------------------

export interface RetentionCohort {
  /** Monday (UTC) of the join week, YYYY-MM-DD. */
  joinWeek: string;
  size: number;
  /** Joined and never logged a single game action. */
  neverActive: number;
  /** last-active week (Monday, YYYY-MM-DD) → players whose LAST action fell in it. */
  lastActive: Record<string, number>;
}

export interface RetentionReport {
  /** Every week from the first join to the latest activity, ascending — the grid's columns. */
  weeks: string[];
  cohorts: RetentionCohort[];
  totalPlayers: number;
}

/**
 * Players by join week × last-active week. "Active" = logged a game action
 * (a game_log row: every successful player mutation — turns spent and
 * otherwise). The last action is the newest row by id (bigserial = time
 * order), which rides the (galaxy, player, id) index.
 */
export async function retentionCohorts(db: Db, galaxyId: string): Promise<RetentionReport> {
  const rows = (await db.execute(dsql`
    with p as (
      select
        date_trunc('week', pl.joined_at at time zone 'UTC')::date as join_week,
        (
          select gl.at from game_log gl
          where gl.galaxy_id = pl.galaxy_id and gl.player_id = pl.id
          order by gl.id desc limit 1
        ) as last_at
      from players pl
      where pl.galaxy_id = ${galaxyId}
    )
    select
      join_week::text as join_week,
      (date_trunc('week', last_at at time zone 'UTC')::date)::text as active_week,
      count(*)::int as n
    from p
    group by 1, 2
    order by 1, 2
  `)) as unknown as Array<{ join_week: string; active_week: string | null; n: number }>;

  const cohorts = new Map<string, RetentionCohort>();
  const weekSet = new Set<string>();
  let totalPlayers = 0;
  for (const r of rows) {
    const cohort = cohorts.get(r.join_week) ?? { joinWeek: r.join_week, size: 0, neverActive: 0, lastActive: {} };
    cohort.size += r.n;
    totalPlayers += r.n;
    weekSet.add(r.join_week);
    if (r.active_week === null) cohort.neverActive += r.n;
    else {
      cohort.lastActive[r.active_week] = (cohort.lastActive[r.active_week] ?? 0) + r.n;
      weekSet.add(r.active_week);
    }
    cohorts.set(r.join_week, cohort);
  }
  return { weeks: fillWeeks([...weekSet]), cohorts: [...cohorts.values()], totalPlayers };
}

/** Contiguous Mondays from min to max — a quiet week still gets a column. */
function fillWeeks(weeks: string[]): string[] {
  if (weeks.length === 0) return [];
  const sorted = [...weeks].sort();
  const out: string[] = [];
  const end = Date.parse(`${sorted[sorted.length - 1]}T00:00:00Z`);
  for (let t = Date.parse(`${sorted[0]}T00:00:00Z`); t <= end; t += 7 * 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Investment outcomes + "are these systems used at all?"
// ---------------------------------------------------------------------------

/** The game_log actions each usage line counts (tRPC procedure paths). */
export const USAGE_SYSTEMS = [
  { key: "missions", label: "Missions (goal claims)", actions: ["goals.claim", "goals.claimTier", "goals.claimEpic"] },
  { key: "bank", label: "Bank deposits", actions: ["bank.deposit"] },
  { key: "mercs", label: "Mercenary contracts", actions: ["mercs.hire"] },
  { key: "fleets", label: "Fleets", actions: ["fleet.form", "fleet.join", "fleet.strike"] },
  { key: "corps", label: "Corp membership", actions: ["corps.create", "corps.join"] },
  { key: "planets", label: "Planets", actions: ["planets.claim", "planets.build"] },
  { key: "ports", label: "Port capture", actions: ["capture.capture", "capture.release", "capture.raze"] },
  { key: "hulls", label: "Hull purchases", actions: ["ship.buy"] },
] as const;

export interface UsageLine {
  key: string;
  label: string;
  /** Distinct captains who ever did ANY of the line's actions. */
  players: number;
  actions: Array<{ action: string; calls: number; players: number }>;
  /** What is true right now, where a live table can say. */
  now: { label: string; value: number } | null;
}

export interface OutcomesReport {
  totalPlayers: number;
  planets: {
    claims: number;
    claimers: number;
    owned: number;
    /** Owned planets by their highest structure level. */
    noStructures: number;
    builtL1: number;
    builtPastL1: number;
    starbases: number;
  };
  ports: {
    captures: number;
    released: number;
    razed: number;
    heldNow: number;
    /** PortReverted events still inside the feed-retention window. */
    revertedDelinquent: number;
    revertedCorpDissolved: number;
    revertWindowDays: number;
  };
  hulls: Array<{ tier: number | null; purchases: number; buyers: number }>;
  usage: UsageLine[];
}

export async function investmentOutcomes(db: Db, galaxyId: string): Promise<OutcomesReport> {
  const tracked = USAGE_SYSTEMS.flatMap((s) => [...s.actions]);
  const [logRows, [playerCount], planetRow, [heldRow], revertRows, liveRows, catalog] = await Promise.all([
    db
      .select({
        action: gameLog.action,
        playerId: gameLog.playerId,
        classKey: dsql<string | null>`${gameLog.details}->>'classKey'`,
        calls: dsql<number>`count(*)::int`,
      })
      .from(gameLog)
      .where(and(eq(gameLog.galaxyId, galaxyId), inArray(gameLog.action, tracked)))
      .groupBy(gameLog.action, gameLog.playerId, dsql`${gameLog.details}->>'classKey'`),
    db.select({ n: count() }).from(players).where(eq(players.galaxyId, galaxyId)),
    db.execute(dsql`
      select
        count(*)::int as owned,
        count(*) filter (where top = 0)::int as none,
        count(*) filter (where top = 1)::int as l1,
        count(*) filter (where top >= 2)::int as past_l1,
        count(*) filter (where is_starbase)::int as starbases
      from (
        select p.is_starbase,
          coalesce((select max(v.value::int) from jsonb_each_text(p.structures) v where v.value ~ '^[0-9]+$'), 0) as top
        from planets p
        where p.galaxy_id = ${galaxyId} and p.owner_player_id is not null
      ) t
    `) as unknown as Promise<Array<{ owned: number; none: number; l1: number; past_l1: number; starbases: number }>>,
    db.select({ n: count() }).from(ports).where(and(eq(ports.galaxyId, galaxyId), isNotNull(ports.ownerCorpId))),
    db
      .select({ reason: dsql<string | null>`${outboxEvents.payload}->>'reason'`, n: dsql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, galaxyId), eq(outboxEvents.eventType, "PortReverted")))
      .groupBy(dsql`${outboxEvents.payload}->>'reason'`),
    Promise.all([
      db.select({ n: count() }).from(mercContracts).where(eq(mercContracts.galaxyId, galaxyId)),
      db.select({ n: count() }).from(fleets).where(eq(fleets.galaxyId, galaxyId)),
      db
        .select({ n: count() })
        .from(players)
        .where(and(eq(players.galaxyId, galaxyId), isNotNull(players.corpId))),
      db
        .select({ n: count() })
        .from(players)
        .where(and(eq(players.galaxyId, galaxyId), dsql`${players.bankCredits} > 0`)),
    ]),
    getShipCatalog(db as never, galaxyId).catch(() => null),
  ]);

  const planetAgg = (planetRow as Array<{ owned: number; none: number; l1: number; past_l1: number; starbases: number }>)[0];
  const [[mercsNow], [fleetsNow], [corpNow], [bankNow]] = liveRows;
  const nowByKey: Record<string, { label: string; value: number }> = {
    bank: { label: "captains with a bank balance", value: bankNow?.n ?? 0 },
    mercs: { label: "live contracts", value: mercsNow?.n ?? 0 },
    fleets: { label: "fleets formed now", value: fleetsNow?.n ?? 0 },
    corps: { label: "captains in a corp now", value: corpNow?.n ?? 0 },
    planets: { label: "planets owned now", value: planetAgg?.owned ?? 0 },
    ports: { label: "ports held now", value: heldRow?.n ?? 0 },
  };

  // Per-action calls + distinct captains, and per-line distinct captains.
  const byAction = new Map<string, { calls: number; players: Set<string> }>();
  for (const r of logRows) {
    const a = byAction.get(r.action) ?? { calls: 0, players: new Set<string>() };
    a.calls += r.calls;
    if (r.playerId) a.players.add(r.playerId);
    byAction.set(r.action, a);
  }
  const usage: UsageLine[] = USAGE_SYSTEMS.map((s) => {
    const everyone = new Set<string>();
    const actions = s.actions.map((action) => {
      const a = byAction.get(action);
      for (const p of a?.players ?? []) everyone.add(p);
      return { action, calls: a?.calls ?? 0, players: a?.players.size ?? 0 };
    });
    return { key: s.key, label: s.label, players: everyone.size, actions, now: nowByKey[s.key] ?? null };
  });

  // Hull swaps per tier: ship.buy rows, classKey → tier through THIS galaxy's catalog.
  const tierOf = new Map<string, number>((catalog?.classes ?? []).map((c) => [c.key, c.tier]));
  const hullTiers = new Map<number | null, { purchases: number; buyers: Set<string> }>();
  for (const r of logRows) {
    if (r.action !== "ship.buy") continue;
    const tier = r.classKey ? (tierOf.get(r.classKey) ?? null) : null;
    const t = hullTiers.get(tier) ?? { purchases: 0, buyers: new Set<string>() };
    t.purchases += r.calls;
    if (r.playerId) t.buyers.add(r.playerId);
    hullTiers.set(tier, t);
  }
  const hulls = [...hullTiers.entries()]
    .map(([tier, t]) => ({ tier, purchases: t.purchases, buyers: t.buyers.size }))
    .sort((a, b) => (a.tier ?? 99) - (b.tier ?? 99));

  const action = (k: string) => byAction.get(k);
  const reverted = (reason: string) => revertRows.find((r) => r.reason === reason)?.n ?? 0;
  return {
    totalPlayers: playerCount?.n ?? 0,
    planets: {
      claims: action("planets.claim")?.calls ?? 0,
      claimers: action("planets.claim")?.players.size ?? 0,
      owned: planetAgg?.owned ?? 0,
      noStructures: planetAgg?.none ?? 0,
      builtL1: planetAgg?.l1 ?? 0,
      builtPastL1: planetAgg?.past_l1 ?? 0,
      starbases: planetAgg?.starbases ?? 0,
    },
    ports: {
      captures: action("capture.capture")?.calls ?? 0,
      released: action("capture.release")?.calls ?? 0,
      razed: action("capture.raze")?.calls ?? 0,
      heldNow: heldRow?.n ?? 0,
      revertedDelinquent: reverted("delinquent"),
      revertedCorpDissolved: reverted("corp_dissolved"),
      revertWindowDays: FEED_RETENTION_DAYS,
    },
    hulls,
    usage,
  };
}

// ---------------------------------------------------------------------------
// 3. NPC encounter outcomes
// ---------------------------------------------------------------------------

export type EncounterCounts = Record<NpcEncounterOutcome, number>;

export interface EncounterRow {
  day: string;
  counts: EncounterCounts;
  /** Hails nobody answered: walked away / let expire (hails − resolutions, ≥ 0). */
  fled: number;
  /** nav.move + nav.warp actions that day — the hit-rate denominator. */
  moves: number;
}

export interface EncounterReport {
  days: Array<EncounterRow & { players: number }>;
  players: Array<EncounterRow & { playerId: string; handle: string | null }>;
  /** True when the per-player list was cut at PLAYER_ROW_CAP. */
  truncated: boolean;
}

const PLAYER_ROW_CAP = 500;
const NAV_ACTIONS = ["nav.move", "nav.warp"];

function emptyCounts(): EncounterCounts {
  return Object.fromEntries(NPC_ENCOUNTER_OUTCOMES.map((o) => [o, 0])) as EncounterCounts;
}

function fledOf(c: EncounterCounts): number {
  const resolved = NPC_ENCOUNTER_RESOLUTIONS.reduce((sum, o) => sum + c[o], 0);
  return Math.max(0, c.hail - resolved);
}

/** Per player per UTC day: encounters by outcome, over the last `days` days (today included). */
export async function encounterOutcomes(db: Db, galaxyId: string, days: number, now = new Date()): Promise<EncounterReport> {
  const since = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const [encRows, moveRows] = await Promise.all([
    db
      .select({
        day: dsql<string>`${npcEncounterDaily.day}::text`,
        playerId: npcEncounterDaily.playerId,
        handle: players.handle,
        outcome: npcEncounterDaily.outcome,
        n: npcEncounterDaily.count,
      })
      .from(npcEncounterDaily)
      .leftJoin(players, eq(players.id, npcEncounterDaily.playerId))
      .where(and(eq(npcEncounterDaily.galaxyId, galaxyId), gte(npcEncounterDaily.day, since))),
    db
      .select({
        day: dsql<string>`(${gameLog.at} at time zone 'UTC')::date::text`,
        playerId: gameLog.playerId,
        n: dsql<number>`count(*)::int`,
      })
      .from(gameLog)
      .where(
        and(
          eq(gameLog.galaxyId, galaxyId),
          inArray(gameLog.action, NAV_ACTIONS),
          dsql`${gameLog.at} >= ${since}::date`
        )
      )
      .groupBy(dsql`1`, gameLog.playerId),
  ]);

  const moves = new Map<string, number>();
  for (const r of moveRows) if (r.playerId) moves.set(`${r.day}|${r.playerId}`, r.n);

  const perPlayer = new Map<string, EncounterRow & { playerId: string; handle: string | null }>();
  for (const r of encRows) {
    const k = `${r.day}|${r.playerId}`;
    const row = perPlayer.get(k) ?? {
      day: r.day,
      playerId: r.playerId,
      handle: r.handle,
      counts: emptyCounts(),
      fled: 0,
      moves: moves.get(k) ?? 0,
    };
    if ((NPC_ENCOUNTER_OUTCOMES as readonly string[]).includes(r.outcome)) row.counts[r.outcome as NpcEncounterOutcome] += r.n;
    perPlayer.set(k, row);
  }

  const perDay = new Map<string, EncounterRow & { players: number }>();
  for (const row of perPlayer.values()) {
    row.fled = fledOf(row.counts);
    const d = perDay.get(row.day) ?? { day: row.day, counts: emptyCounts(), fled: 0, moves: 0, players: 0 };
    for (const o of NPC_ENCOUNTER_OUTCOMES) d.counts[o] += row.counts[o];
    d.fled += row.fled;
    d.players += 1;
    perDay.set(row.day, d);
  }
  // Moves count for EVERY captain who moved that day, encountered or not —
  // otherwise the day's hit rate only divides by the unlucky.
  for (const r of moveRows) {
    const d = perDay.get(r.day) ?? { day: r.day, counts: emptyCounts(), fled: 0, moves: 0, players: 0 };
    d.moves += r.n;
    perDay.set(r.day, d);
  }

  const total = (r: EncounterRow) => r.counts.ambush + r.counts.hail;
  const playerRows = [...perPlayer.values()].sort((a, b) => b.day.localeCompare(a.day) || total(b) - total(a));
  return {
    days: [...perDay.values()].sort((a, b) => b.day.localeCompare(a.day)),
    players: playerRows.slice(0, PLAYER_ROW_CAP),
    truncated: playerRows.length > PLAYER_ROW_CAP,
  };
}

// ---------------------------------------------------------------------------
// 4. First-session funnel (#427)
// ---------------------------------------------------------------------------

/**
 * The first-hour funnel, in order. Each step counts captains who EVER did it
 * (a captain who sold before buying still counts at both trade steps), so a
 * step can't exceed `joined`, and the drop between steps is the leak.
 *
 * - acted: any game action besides the join itself (game_log)
 * - firstTrade: a `trade.buy` or `trade.sell`
 * - firstSell: a `trade.sell`
 * - profitableSell: `stats.profitableSells` ≥ 1 — a sale over its cost
 *   basis. Counted from the release that added the counter; earlier sales
 *   aren't in it, so on an older cohort this step under-reads.
 * - reachedL2 / reachedL3: current level (XP never decreases)
 * - returnedNextDay: an action on a LATER UTC day than the join day, over
 *   captains who joined before today (`returnEligible`) — today's joiners
 *   haven't had the chance yet.
 *
 * "Active" means a game MUTATION: game_log records actions, not screens, so
 * a captain who came back and only looked around doesn't count as returned.
 */
export const FIRST_SESSION_STEPS = [
  "joined",
  "acted",
  "firstTrade",
  "firstSell",
  "profitableSell",
  "reachedL2",
  "reachedL3",
  "returnedNextDay",
] as const;
export type FirstSessionStep = (typeof FIRST_SESSION_STEPS)[number];

const JOIN_ACTION = "player.joinSeason";
/** The leak the issue measured: never past L3, never back after day one. */
const QUIT_LEVEL_CEILING = 3;

export interface FirstSessionFunnel {
  galaxyId: string;
  /** Cohort filter echo: joined at/after this UTC day (null = whole season). */
  joinedSince: string | null;
  steps: Record<FirstSessionStep, number>;
  /** Denominator for returnedNextDay: joined before today (UTC). */
  returnEligible: number;
  /** Median minutes from join to the step (null = nobody got there). */
  medianMinutes: { firstTrade: number | null; firstSell: number | null };
  /**
   * The issue's leak: return-eligible captains still at L1–3 who never came
   * back after their join day — what their session looked like, where it ended.
   */
  quitters: {
    count: number;
    medianActions: number | null;
    /** First action → last action, minutes. */
    medianSessionMinutes: number | null;
    /** Their LAST game action, most common first (null = never acted). */
    lastActions: Array<{ action: string | null; players: number }>;
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export async function firstSessionFunnel(
  db: Db,
  galaxyId: string,
  opts: { joinedSince?: string | null; now?: Date } = {}
): Promise<FirstSessionFunnel> {
  const now = opts.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const since = opts.joinedSince ?? null;
  const rows = (await db.execute(dsql`
    with p as (
      select
        pl.id,
        pl.joined_at,
        pl.level,
        coalesce((pl.stats->>'profitableSells')::numeric, 0)::int as profitable_sells,
        (pl.joined_at at time zone 'UTC')::date as join_day
      from players pl
      where pl.galaxy_id = ${galaxyId}
        and (${since}::date is null or pl.joined_at >= ${since}::date)
    ),
    a as (
      select
        gl.player_id,
        count(*)::int as actions,
        min(gl.at) as first_at,
        max(gl.at) as last_at,
        min(gl.at) filter (where gl.action in ('trade.buy', 'trade.sell')) as first_trade_at,
        min(gl.at) filter (where gl.action = 'trade.sell') as first_sell_at,
        bool_or((gl.at at time zone 'UTC')::date > p.join_day) as returned
      from game_log gl
      join p on p.id = gl.player_id
      where gl.galaxy_id = ${galaxyId} and gl.action <> ${JOIN_ACTION}
      group by gl.player_id
    )
    select
      p.join_day::text as join_day,
      p.level,
      p.profitable_sells,
      coalesce(a.actions, 0) as actions,
      extract(epoch from (a.first_trade_at - p.joined_at)) / 60 as trade_min,
      extract(epoch from (a.first_sell_at - p.joined_at)) / 60 as sell_min,
      extract(epoch from (a.last_at - a.first_at)) / 60 as session_min,
      coalesce(a.returned, false) as returned,
      (
        select gl.action from game_log gl
        where gl.galaxy_id = ${galaxyId} and gl.player_id = p.id and gl.action <> ${JOIN_ACTION}
        order by gl.id desc limit 1
      ) as last_action
    from p
    left join a on a.player_id = p.id
  `)) as unknown as Array<{
    join_day: string;
    level: number;
    profitable_sells: number;
    actions: number;
    trade_min: string | number | null;
    sell_min: string | number | null;
    session_min: string | number | null;
    returned: boolean;
    last_action: string | null;
  }>;

  const steps = Object.fromEntries(FIRST_SESSION_STEPS.map((s) => [s, 0])) as Record<FirstSessionStep, number>;
  const tradeMinutes: number[] = [];
  const sellMinutes: number[] = [];
  const quitActions: number[] = [];
  const quitSessions: number[] = [];
  const lastActions = new Map<string | null, number>();
  let returnEligible = 0;
  let quitters = 0;
  for (const r of rows) {
    steps.joined++;
    if (r.actions > 0) steps.acted++;
    if (r.trade_min !== null) {
      steps.firstTrade++;
      tradeMinutes.push(Number(r.trade_min));
    }
    if (r.sell_min !== null) {
      steps.firstSell++;
      sellMinutes.push(Number(r.sell_min));
    }
    if (r.profitable_sells > 0) steps.profitableSell++;
    if (r.level >= 2) steps.reachedL2++;
    if (r.level >= 3) steps.reachedL3++;
    if (r.join_day < today) {
      returnEligible++;
      if (r.returned) steps.returnedNextDay++;
      else if (r.level <= QUIT_LEVEL_CEILING) {
        quitters++;
        quitActions.push(r.actions);
        if (r.session_min !== null) quitSessions.push(Number(r.session_min));
        lastActions.set(r.last_action, (lastActions.get(r.last_action) ?? 0) + 1);
      }
    }
  }
  const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
  return {
    galaxyId,
    joinedSince: since,
    steps,
    returnEligible,
    medianMinutes: { firstTrade: round(median(tradeMinutes)), firstSell: round(median(sellMinutes)) },
    quitters: {
      count: quitters,
      medianActions: median(quitActions),
      medianSessionMinutes: round(median(quitSessions)),
      lastActions: [...lastActions.entries()]
        .map(([action, players]) => ({ action, players }))
        .sort((a, b) => b.players - a.players || String(a.action).localeCompare(String(b.action))),
    },
  };
}
