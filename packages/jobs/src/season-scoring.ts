/**
 * Season scoring jobs — Dominion accrual (#390), the boards' totals (#391),
 * the countdown stories (#392), and the creation-time pin of the next-season
 * rules (#386/#389/#391). Pure rules live in @bbs/domain season-scoring.ts.
 */
import { and, eq, gt, inArray, isNotNull, isNull, sql as dsql } from "drizzle-orm";
import { corps, dominionAccruals, outboxEvents, planets, players, ports, seasons, seasonWarnings, type Db } from "@bbs/db";
import {
  NEXT_SEASON_SCORING_RULES,
  dominionLead,
  dominionPointsFor,
  dominionPortCreditee,
  dominionStorySlot,
  getCycleBoundary,
  structureLevelsOf,
  validateSeasonScoringConfig,
  type DominionHoldings,
  type SeasonScoringConfig,
} from "@bbs/domain";
import { ConfigError, SEASON_SCORING_CONFIG_KEY, getSeasonScoringConfig, setGameConfig } from "./config.js";
import { galaxyScope } from "./season-progression.js";

const DAY_MS = 86_400_000;

/**
 * Pin the next-season rules to a NEW season at creation (W4: next season
 * only). Same contract as pinSeasonProgression: runs BEFORE the galaxy
 * exists, the base is whatever the galaxy would have inherited (global row
 * or defaults — weights are the operator's dials), and the rule flags are
 * forced ON. A galaxy without this row keeps every classic behaviour.
 */
export async function pinSeasonScoring(db: Db, input: { galaxyId: string; updatedBy: string }): Promise<SeasonScoringConfig> {
  const base = await getSeasonScoringConfig(db, input.galaxyId);
  const config: SeasonScoringConfig = { ...base, ...NEXT_SEASON_SCORING_RULES };
  const errors = validateSeasonScoringConfig(config);
  if (errors.length > 0) throw new ConfigError(`season_scoring pin for ${input.galaxyId} is invalid:\n${errors.join("\n")}`);
  await setGameConfig(db, {
    scope: galaxyScope(input.galaxyId),
    key: SEASON_SCORING_CONFIG_KEY,
    value: config,
    updatedBy: input.updatedBy,
    changeNote: "season scoring rules pinned at creation (Dominion counts, one season score, economy awards)",
  });
  return config;
}

/**
 * Dominion accrual for one galaxy at one 4h boundary (#390). Idempotent per
 * tick: the (galaxy, player, boundary) primary key turns a re-run into a
 * no-op. Only ACTIVE captains accrue; bare rocks add 0 (points come from
 * structure levels), so a captain holding only rocks writes no row.
 */
export async function runDominionAccrual(
  db: Db,
  galaxyId: string,
  config: SeasonScoringConfig,
  now = new Date()
): Promise<{ accrued: number }> {
  const boundaryAt = getCycleBoundary(now).currentBoundary;
  const active = await db
    .select({ id: players.id, corpId: players.corpId })
    .from(players)
    .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)));
  if (active.length === 0) return { accrued: 0 };
  const activeIds = new Set(active.map((p) => p.id));
  const membersOf = new Map<string, Set<string>>();
  for (const p of active) {
    if (!p.corpId) continue;
    const set = membersOf.get(p.corpId) ?? new Set<string>();
    set.add(p.id);
    membersOf.set(p.corpId, set);
  }

  const holdings = new Map<string, DominionHoldings>();
  const holdingOf = (playerId: string): DominionHoldings => {
    let h = holdings.get(playerId);
    if (!h) {
      h = { ports: 0, planets: 0, structureLevels: 0, starbases: 0 };
      holdings.set(playerId, h);
    }
    return h;
  };

  const held = await db
    .select({ capturedByPlayerId: ports.capturedByPlayerId, ownerCorpId: ports.ownerCorpId, leaderPlayerId: corps.leaderPlayerId })
    .from(ports)
    .innerJoin(corps, eq(corps.id, ports.ownerCorpId))
    .where(and(eq(ports.galaxyId, galaxyId), isNotNull(ports.ownerCorpId), eq(ports.destroyed, false)));
  for (const port of held) {
    const creditee = dominionPortCreditee({
      capturedByPlayerId: port.capturedByPlayerId,
      leaderPlayerId: port.leaderPlayerId,
      members: membersOf.get(port.ownerCorpId!) ?? new Set(),
    });
    if (creditee) holdingOf(creditee).ports += 1;
  }

  const owned = await db
    .select({ ownerPlayerId: planets.ownerPlayerId, structures: planets.structures, isStarbase: planets.isStarbase })
    .from(planets)
    .where(and(eq(planets.galaxyId, galaxyId), isNotNull(planets.ownerPlayerId)));
  for (const planet of owned) {
    if (!activeIds.has(planet.ownerPlayerId!)) continue;
    const h = holdingOf(planet.ownerPlayerId!);
    h.planets += 1;
    h.structureLevels += structureLevelsOf(planet.structures as Record<string, unknown>);
    if (planet.isStarbase) h.starbases += 1;
  }

  const rows = [...holdings.entries()]
    .map(([playerId, h]) => ({ galaxyId, playerId, boundaryAt, points: dominionPointsFor(h, config.dominion), ...h }))
    .filter((r) => r.points > 0);
  if (rows.length === 0) return { accrued: 0 };
  const inserted = await db
    .insert(dominionAccruals)
    .values(rows)
    .onConflictDoNothing({ target: [dominionAccruals.galaxyId, dominionAccruals.playerId, dominionAccruals.boundaryAt] })
    .returning({ playerId: dominionAccruals.playerId });
  return { accrued: inserted.length };
}

/** playerId → { season, recent } Dominion totals for a galaxy. */
export async function dominionTotals(
  db: Db,
  galaxyId: string,
  opts: { recentWindowDays: number; now?: Date; playerIds?: readonly string[] }
): Promise<Map<string, { season: number; recent: number }>> {
  if (opts.playerIds && opts.playerIds.length === 0) return new Map();
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.recentWindowDays * DAY_MS);
  const where = opts.playerIds
    ? and(eq(dominionAccruals.galaxyId, galaxyId), inArray(dominionAccruals.playerId, [...opts.playerIds]))
    : eq(dominionAccruals.galaxyId, galaxyId);
  const rows = await db
    .select({
      playerId: dominionAccruals.playerId,
      season: dsql<string>`coalesce(sum(${dominionAccruals.points}), 0)::bigint`,
      recent: dsql<string>`coalesce(sum(${dominionAccruals.points}) filter (where ${dominionAccruals.boundaryAt} >= ${cutoff.toISOString()}::timestamptz), 0)::bigint`,
    })
    .from(dominionAccruals)
    .where(where)
    .groupBy(dominionAccruals.playerId);
  return new Map(rows.map((r) => [r.playerId, { season: Number(r.season), recent: Number(r.recent) }]));
}

export interface DominionBoards {
  players: Array<{ playerId: string; handle: string; level: number; corpId: string | null; season: number; recent: number }>;
  corps: Array<{ corpId: string; corpName: string; season: number; recent: number; members: number }>;
}

/**
 * Both Dominion boards for a galaxy — ACTIVE captains only, corp = Σ of its
 * current members (#390). Unsorted: callers order by the window they show.
 * Totals only — no holdings detail, no sectors.
 */
export async function dominionBoards(db: Db, galaxyId: string, opts: { recentWindowDays: number; now?: Date }): Promise<DominionBoards> {
  const totals = await dominionTotals(db, galaxyId, opts);
  const active = await db
    .select({ id: players.id, handle: players.handle, level: players.level, corpId: players.corpId })
    .from(players)
    .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)));
  const boardPlayers = active
    .map((p) => ({ playerId: p.id, handle: p.handle, level: p.level, corpId: p.corpId, ...(totals.get(p.id) ?? { season: 0, recent: 0 }) }))
    .filter((p) => p.season > 0);
  const byCorp = new Map<string, { season: number; recent: number; members: number }>();
  for (const p of active) {
    if (!p.corpId) continue;
    const t = totals.get(p.id) ?? { season: 0, recent: 0 };
    const entry = byCorp.get(p.corpId) ?? { season: 0, recent: 0, members: 0 };
    entry.season += t.season;
    entry.recent += t.recent;
    entry.members += 1;
    byCorp.set(p.corpId, entry);
  }
  const corpIds = [...byCorp.entries()].filter(([, v]) => v.season > 0).map(([id]) => id);
  const names = corpIds.length
    ? await db.select({ id: corps.id, name: corps.name }).from(corps).where(inArray(corps.id, corpIds))
    : [];
  const nameOf = new Map(names.map((c) => [c.id, c.name]));
  return {
    players: boardPlayers,
    corps: corpIds.map((corpId) => ({ corpId, corpName: nameOf.get(corpId) ?? "Unknown Corp", ...byCorp.get(corpId)! })),
  };
}

/**
 * #392 — the Dominion countdown story: "Corp A leads Dominion by N", once a
 * day in the final `countdownStoryDays` of a season whose PINNED rules count
 * Dominion. Exactly-once per day-slot via season_warnings (the countdown
 * warnings' ledger; slot keys `dominion_<daysLeft>` never collide with
 * theirs). A slot with nobody on the board is burned silently.
 */
export async function runDominionCountdownStory(
  db: Db,
  galaxyId: string,
  config: SeasonScoringConfig,
  now = new Date()
): Promise<{ posted: string | null }> {
  if (!config.dominionCounts) return { posted: null };
  const [season] = await db
    .select({ id: seasons.id, name: seasons.name, endAt: seasons.endAt })
    .from(seasons)
    .where(and(eq(seasons.galaxyId, galaxyId), eq(seasons.status, "active"), isNotNull(seasons.endAt), gt(seasons.endAt, now)))
    .limit(1);
  if (!season) return { posted: null };
  const slot = dominionStorySlot({ endAt: season.endAt!, now, countdownStoryDays: config.countdownStoryDays });
  if (!slot) return { posted: null };
  const [already] = await db
    .select({ key: seasonWarnings.thresholdKey })
    .from(seasonWarnings)
    .where(and(eq(seasonWarnings.seasonId, season.id), eq(seasonWarnings.thresholdKey, slot.key)))
    .limit(1);
  if (already) return { posted: null };

  const boards = await dominionBoards(db, galaxyId, { recentWindowDays: config.dominion.recentWindowDays, now });
  const corpLead = dominionLead(boards.corps.map((c) => ({ id: c.corpId, name: c.corpName, points: c.season })));
  const soloLead = dominionLead(boards.players.map((p) => ({ id: p.playerId, name: p.handle, points: p.season })));

  return db.transaction(async (tx) => {
    const claimed = await tx
      .insert(seasonWarnings)
      .values({ seasonId: season.id, thresholdKey: slot.key, announced: !!(corpLead || soloLead) })
      .onConflictDoNothing({ target: [seasonWarnings.seasonId, seasonWarnings.thresholdKey] })
      .returning({ key: seasonWarnings.thresholdKey });
    if (claimed.length === 0 || (!corpLead && !soloLead)) return { posted: null };
    await tx.insert(outboxEvents).values({
      galaxyId,
      playerId: null, // public lane — and NO `corpId` key (it would confine the story to one corp)
      eventType: "DominionStandings",
      payload: {
        seasonId: season.id,
        seasonName: season.name,
        daysLeft: slot.daysLeft,
        leaderCorpId: corpLead?.leader.id ?? null,
        leaderCorpName: corpLead?.leader.name ?? null,
        leaderPoints: corpLead?.leader.points ?? null,
        runnerUpCorpId: corpLead?.runnerUp?.id ?? null,
        runnerUpCorpName: corpLead?.runnerUp?.name ?? null,
        margin: corpLead?.margin ?? null,
        soloLeaderPlayerId: soloLead?.leader.id ?? null,
        soloLeaderHandle: soloLead?.leader.name ?? null,
        soloLeaderPoints: soloLead?.leader.points ?? null,
      },
    });
    return { posted: slot.key };
  });
}
