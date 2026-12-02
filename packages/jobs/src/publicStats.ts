/**
 * Public stats publisher — the ONLY path from the database to the open web.
 *
 * bigbangsmugglers.com is a static Hugo site with no App Check attestation,
 * so it never calls the game API. The worker builds two small JSON documents
 * here and writes them through a `PublicStatsSink` (GCS in production, a Map
 * in tests) into a public-read bucket the site fetches from.
 *
 * Cadence (apps/worker):
 *  - every 4h world tick, after the season-end sweep (numbers refresh);
 *  - a 5-minute roster sweep republishes ONLY when `publicStatsFingerprint`
 *    changes — a season created, activated, or ended shows up on the site
 *    within minutes rather than at the next boundary;
 *  - once at boot.
 *
 * Idempotent: every run overwrites the same two objects. Two worker instances
 * or a dead-man double-run just write the same bytes twice.
 *
 * SAFETY: `buildPublicStats` is pure and takes explicitly projected rows; the
 * contracts schemas are `.strict()` and are parsed BEFORE the write, so an
 * accidental extra column throws here rather than shipping. Handles only;
 * credits bucketed; never ids, emails, sectors, alignment or standing.
 */
import { asc, desc, eq, isNull, sql, and } from "drizzle-orm";
import { galaxies, players, seasons, seasonSummaries, type Db } from "@bbs/db";
import { bucketedCredits } from "@bbs/domain";
import {
  PUBLIC_STATS_ENDING_SOON_DAYS,
  PUBLIC_STATS_LEADER_LIMIT,
  PUBLIC_STATS_PAST_LIMIT,
  publicSeasonDoc,
  publicStatsDoc,
  type PublicLeaderRow,
  type PublicSeasonDoc,
  type PublicSeasonEntry,
  type PublicStatsDoc,
} from "@bbs/contracts";
import { PUBLIC_STATS_FILES } from "@bbs/shared";

// ── Sink seam ───────────────────────────────────────────────────────────────

export interface PublicStatsWriteOptions {
  contentType: string;
  cacheControl: string;
}

/** Where the documents go. The worker's GCS implementation lives in apps/worker. */
export interface PublicStatsSink {
  write(name: string, body: string, opts: PublicStatsWriteOptions): Promise<void>;
}

/** Browser + CDN cache ceiling. Shorter than the roster sweep, so a lifecycle change shows within ~10 min. */
export const PUBLIC_STATS_CACHE_CONTROL = "public, max-age=300";

export interface MemoryPublicStatsSink extends PublicStatsSink {
  files: Map<string, { body: string } & PublicStatsWriteOptions>;
}

/** Test/dev sink: keeps the last write per object name. */
export function memoryPublicStatsSink(): MemoryPublicStatsSink {
  const files = new Map<string, { body: string } & PublicStatsWriteOptions>();
  return {
    files,
    async write(name, body, opts) {
      files.set(name, { body, ...opts });
    },
  };
}

// ── Pure builder ────────────────────────────────────────────────────────────

/** One active season, already projected to the columns the document needs. */
export interface PublicStatsSeasonInput {
  id: string;
  name: string;
  startAt: Date | null;
  endAt: Date | null;
  maxPlayers: number;
  sectorCount: number;
  pvpEnabled: boolean;
  currentPlayers: number;
  /** Top rows, already ordered best-first (the loader orders by xp desc). */
  leaders: Array<{ handle: string; level: number; xp: number; credits: number; bankCredits: number }>;
}

/** One season_summaries row. `topBoard` is the raw jsonb — it carries playerIds and is re-projected here. */
export interface PublicStatsPastInput {
  id: string;
  name: string;
  headline: string;
  endedAt: Date;
  playerCount: number;
  topBoard: unknown;
}

export interface PublicStatsInput {
  now: Date;
  /** Newest first — `[0]` is the featured season for season.json. */
  seasons: PublicStatsSeasonInput[];
  /** Most recently ended first. */
  past: PublicStatsPastInput[];
}

export interface PublicStatsDocs {
  season: PublicSeasonDoc;
  stats: PublicStatsDoc;
}

const DAY_MS = 86_400_000;

function daysLeft(endAt: Date | null, now: Date): number | null {
  if (!endAt) return null;
  return Math.max(0, Math.ceil((endAt.getTime() - now.getTime()) / DAY_MS));
}

function statusFor(endAt: Date | null, now: Date): "Active" | "Ending soon" {
  const days = daysLeft(endAt, now);
  return days !== null && days <= PUBLIC_STATS_ENDING_SOON_DAYS ? "Ending soon" : "Active";
}

function leaderRow(rank: number, row: { handle: string; level: number | null; xp: number; credits: number }): PublicLeaderRow {
  return {
    rank,
    handle: row.handle,
    level: row.level,
    xp: Math.max(0, Math.floor(row.xp)),
    credits: bucketedCredits(row.credits),
  };
}

/**
 * The ceremony's `topBoard` jsonb ([{playerId, handle, score, xp, credits}])
 * re-projected to the public row. Defensive on shape: the record is written
 * by our own code, but the public path trusts nothing it did not project.
 */
function pastBoard(raw: unknown): PublicLeaderRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: PublicLeaderRow[] = [];
  for (const item of raw) {
    if (rows.length >= PUBLIC_STATS_LEADER_LIMIT) break;
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.handle !== "string" || r.handle.length === 0) continue;
    const xp = typeof r.xp === "number" && Number.isFinite(r.xp) ? r.xp : 0;
    const credits = typeof r.credits === "number" && Number.isFinite(r.credits) ? r.credits : 0;
    rows.push(leaderRow(rows.length + 1, { handle: r.handle, level: null, xp, credits }));
  }
  return rows;
}

/** Pure: rows in, both documents out (parsed strict — throws on any stray key). */
export function buildPublicStats(input: PublicStatsInput): PublicStatsDocs {
  const generatedAt = input.now.toISOString();

  const seasonEntries: PublicSeasonEntry[] = input.seasons.map((s) => ({
    id: s.id,
    name: s.name,
    status: statusFor(s.endAt, input.now),
    startAt: s.startAt?.toISOString() ?? null,
    endAt: s.endAt?.toISOString() ?? null,
    daysLeft: daysLeft(s.endAt, input.now),
    players: s.currentPlayers,
    playerCap: s.maxPlayers,
    sectors: s.sectorCount,
    pvpEnabled: s.pvpEnabled,
    leaders: s.leaders
      .slice(0, PUBLIC_STATS_LEADER_LIMIT)
      .map((p, i) => leaderRow(i + 1, { handle: p.handle, level: p.level, xp: p.xp, credits: p.credits + p.bankCredits })),
  }));

  const featured = seasonEntries[0];
  const season: PublicSeasonDoc = featured
    ? {
        generatedAt,
        status: featured.status,
        name: featured.name,
        ends: featured.endAt,
        players: featured.players,
        player_cap: featured.playerCap,
        sectors: featured.sectors,
      }
    : { generatedAt, status: "Between seasons", name: null, ends: null, players: null, player_cap: null, sectors: null };

  const past = input.past.slice(0, PUBLIC_STATS_PAST_LIMIT).map((p) => {
    const topBoard = pastBoard(p.topBoard);
    return {
      id: p.id,
      name: p.name,
      headline: p.headline,
      endedAt: p.endedAt.toISOString(),
      players: p.playerCount,
      champion: topBoard[0] ?? null,
      topBoard,
    };
  });

  return {
    season: publicSeasonDoc.parse(season),
    stats: publicStatsDoc.parse({ generatedAt, seasons: seasonEntries, past }),
  };
}

// ── Loader ──────────────────────────────────────────────────────────────────

/** Live enrollment (players who have not left) — the same count season.list shows. */
const CURRENT_PLAYERS_SQL = sql<number>`(select count(*)::int from players sp where sp.galaxy_id = seasons.galaxy_id and sp.left_at is null)`;

/** Every joinable season (newest first) with its top board, plus the recent ceremonies. */
export async function loadPublicStatsInput(db: Db, now: Date): Promise<PublicStatsInput> {
  const rows = await db
    .select({
      id: seasons.id,
      name: seasons.name,
      startAt: seasons.startAt,
      endAt: seasons.endAt,
      maxPlayers: seasons.maxPlayers,
      sectorCount: galaxies.sectorCount,
      pvpEnabled: galaxies.pvpEnabled,
      currentPlayers: CURRENT_PLAYERS_SQL,
    })
    .from(seasons)
    .innerJoin(galaxies, eq(galaxies.id, seasons.galaxyId))
    .where(eq(seasons.status, "active"))
    .orderBy(desc(seasons.createdAt), asc(seasons.id))
    .limit(50);

  const seasonInputs: PublicStatsSeasonInput[] = [];
  for (const r of rows) {
    // Explicit projection — NOTHING else is selected off players.
    const leaders = await db
      .select({
        handle: players.handle,
        level: players.level,
        xp: players.xp,
        credits: players.credits,
        bankCredits: players.bankCredits,
      })
      .from(players)
      .where(and(eq(players.galaxyId, r.id), isNull(players.leftAt)))
      .orderBy(desc(players.xp), asc(players.handle))
      .limit(PUBLIC_STATS_LEADER_LIMIT);
    seasonInputs.push({ ...r, leaders });
  }

  const past = await db
    .select({
      id: seasonSummaries.seasonId,
      name: seasonSummaries.name,
      headline: seasonSummaries.headline,
      endedAt: seasonSummaries.endedAt,
      playerCount: seasonSummaries.playerCount,
      topBoard: seasonSummaries.topBoard,
    })
    .from(seasonSummaries)
    .orderBy(desc(seasonSummaries.endedAt), asc(seasonSummaries.seasonId))
    .limit(PUBLIC_STATS_PAST_LIMIT);

  return { now, seasons: seasonInputs, past };
}

/**
 * Cheap lifecycle fingerprint for the roster sweep: every season's status,
 * planned end and PvP switch, plus the ceremony count. Player counts and XP
 * deliberately stay out — those refresh on the 4h tick; this exists so
 * create/end/activate, and an operator flipping PvP, reach the site in
 * minutes.
 */
export async function publicStatsFingerprint(db: Db): Promise<string> {
  const rows = await db
    .select({
      id: seasons.id,
      status: seasons.status,
      endAt: seasons.endAt,
      maxPlayers: seasons.maxPlayers,
      pvpEnabled: galaxies.pvpEnabled,
    })
    .from(seasons)
    .leftJoin(galaxies, eq(galaxies.id, seasons.galaxyId))
    .orderBy(asc(seasons.id));
  const [summary] = await db.select({ n: sql<number>`count(*)::int` }).from(seasonSummaries);
  return (
    rows
      .map((r) => `${r.id}:${r.status}:${r.endAt?.toISOString() ?? "-"}:${r.maxPlayers}:${r.pvpEnabled === false ? "nopvp" : "pvp"}`)
      .join("|") + `#${summary?.n ?? 0}`
  );
}

export interface PublishPublicStatsResult {
  seasons: number;
  featured: string | null;
  fingerprint: string;
  generatedAt: string;
}

/** Build + write both documents. Throws on a sink failure (callers log and move on). */
export async function publishPublicStats(db: Db, sink: PublicStatsSink, opts: { now?: Date } = {}): Promise<PublishPublicStatsResult> {
  const now = opts.now ?? new Date();
  // Fingerprint FIRST so a lifecycle change racing the load is republished by the next sweep.
  const fingerprint = await publicStatsFingerprint(db);
  const docs = buildPublicStats(await loadPublicStatsInput(db, now));
  const writeOpts: PublicStatsWriteOptions = { contentType: "application/json; charset=utf-8", cacheControl: PUBLIC_STATS_CACHE_CONTROL };
  await sink.write(PUBLIC_STATS_FILES.season, JSON.stringify(docs.season), writeOpts);
  await sink.write(PUBLIC_STATS_FILES.stats, JSON.stringify(docs.stats), writeOpts);
  return {
    seasons: docs.stats.seasons.length,
    featured: docs.season.name,
    fingerprint,
    generatedAt: docs.stats.generatedAt,
  };
}
