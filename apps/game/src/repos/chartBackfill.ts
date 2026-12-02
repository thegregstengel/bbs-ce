/**
 * STARNAV chart backfill.
 *
 * Sectors a captain visited BEFORE migration 0083 have a `sector_visits` row
 * but no `sector_chart` row, so the chart drew them as bare outlines. This
 * writes one `poi`-detail sighting per such sector from the sector's STATIC
 * contents — region, territory, grid, out-links, POI counts, hazards — which
 * is exactly what `navExtras.exploredSectors` already reveals for a visited
 * sector. Nothing live (contacts, deployables, prices) is invented.
 *
 * Idempotent and safe to re-run: it only targets visits with no chart row,
 * and it writes through `writeChartSightings` (the domain's never-downgrade
 * merge + per-captain advisory lock), so a concurrent sweep can only win.
 * `seenAt` = the visit's `last_visited_at`, so ages read truthfully.
 *
 * NEVER writes control (v3.0.1 leak fix). A visit is not a sighting of who
 * holds the sector NOW: stamping current ownership onto every sector a captain
 * ever visited revealed planets and ports claimed long after they left (prod,
 * 2026-10-21 — cleared by ~/bbs-chart-leak-fix.sh). Red comes only from a real
 * arrival, full-tier sweep or active scan. Backfilled rows read explored (green).
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { hazards, landmarks, planets, players, ports, sectorChart, sectorLinks, sectorVisits, sectors, tradingPosts, type Db } from "@bbs/db";
import { writeChartSightings, type ChartSightingAt } from "./chart.js";

export interface ChartBackfillOptions {
  /** Restrict to one galaxy (default: every galaxy that has players). */
  galaxyId?: string;
  /** Write nothing; just count. */
  dryRun?: boolean;
  /** Sightings per write transaction. */
  batchSize?: number;
}

export interface ChartBackfillResult {
  players: number;
  sectors: number;
  written: number;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Visits with no chart row, grouped by captain (one galaxy at a time). */
async function missingByPlayer(
  db: Db,
  galaxyId: string
): Promise<Map<string, { sectorNumber: number; lastVisitedAt: Date }[]>> {
  const rows = await db
    .select({
      playerId: sectorVisits.playerId,
      sectorNumber: sectorVisits.sectorNumber,
      lastVisitedAt: sectorVisits.lastVisitedAt,
    })
    .from(sectorVisits)
    .innerJoin(players, eq(players.id, sectorVisits.playerId))
    .leftJoin(sectorChart, and(eq(sectorChart.playerId, sectorVisits.playerId), eq(sectorChart.sectorNumber, sectorVisits.sectorNumber)))
    .where(and(eq(players.galaxyId, galaxyId), isNull(sectorChart.playerId)));
  const out = new Map<string, { sectorNumber: number; lastVisitedAt: Date }[]>();
  for (const r of rows) {
    const list = out.get(r.playerId) ?? [];
    list.push({ sectorNumber: r.sectorNumber, lastVisitedAt: r.lastVisitedAt });
    out.set(r.playerId, list);
  }
  return out;
}

/** Static facts for a set of sectors in one galaxy — one query per fact family. */
async function staticFacts(db: Db, galaxyId: string, numbers: number[]) {
  const countBy = async (rows: { sectorNumber: number; n: number }[]) => new Map(rows.map((r) => [r.sectorNumber, r.n]));
  const [sectorRows, linkRows, portRows, planetRows, landmarkRows, postRows, hazardRows] = await Promise.all([
    db
      .select({ number: sectors.number, region: sectors.region, territory: sectors.territory, gridX: sectors.gridX, gridY: sectors.gridY })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, galaxyId), inArray(sectors.number, numbers))),
    db
      .select({ from: sectorLinks.fromSector, to: sectorLinks.toSector })
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, galaxyId), inArray(sectorLinks.fromSector, numbers))),
    db
      .select({ sectorNumber: ports.sectorNumber, n: sql<number>`count(*)::int` })
      .from(ports)
      .where(and(eq(ports.galaxyId, galaxyId), inArray(ports.sectorNumber, numbers)))
      .groupBy(ports.sectorNumber),
    db
      .select({ sectorNumber: planets.sectorNumber, n: sql<number>`count(*)::int` })
      .from(planets)
      .where(and(eq(planets.galaxyId, galaxyId), inArray(planets.sectorNumber, numbers)))
      .groupBy(planets.sectorNumber),
    db
      .select({ sectorNumber: landmarks.sectorNumber, n: sql<number>`count(*)::int` })
      .from(landmarks)
      .where(and(eq(landmarks.galaxyId, galaxyId), inArray(landmarks.sectorNumber, numbers)))
      .groupBy(landmarks.sectorNumber),
    db
      .select({ sectorNumber: planets.sectorNumber, n: sql<number>`count(*)::int` })
      .from(tradingPosts)
      .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
      .where(and(eq(planets.galaxyId, galaxyId), inArray(planets.sectorNumber, numbers)))
      .groupBy(planets.sectorNumber),
    db
      .select({ sectorNumber: hazards.sectorNumber, hazardType: hazards.hazardType })
      .from(hazards)
      .where(and(eq(hazards.galaxyId, galaxyId), inArray(hazards.sectorNumber, numbers))),
  ]);
  const links = new Map<number, number[]>();
  for (const l of linkRows) links.set(l.from, [...(links.get(l.from) ?? []), l.to]);
  const hz = new Map<number, Set<string>>();
  for (const h of hazardRows) hz.set(h.sectorNumber, (hz.get(h.sectorNumber) ?? new Set()).add(h.hazardType));
  return {
    sectors: new Map(sectorRows.map((s) => [s.number, s])),
    links,
    ports: await countBy(portRows),
    planets: await countBy(planetRows),
    landmarks: await countBy(landmarkRows),
    posts: await countBy(postRows),
    hazards: hz,
  };
}

export async function backfillChartFromVisits(db: Db, opts: ChartBackfillOptions = {}): Promise<ChartBackfillResult> {
  const batchSize = opts.batchSize ?? 1000;
  const galaxyIds = opts.galaxyId
    ? [opts.galaxyId]
    : (await db.selectDistinct({ galaxyId: players.galaxyId }).from(players)).map((r) => r.galaxyId).filter((g): g is string => !!g);
  const result: ChartBackfillResult = { players: 0, sectors: 0, written: 0 };

  for (const galaxyId of galaxyIds) {
    const missing = await missingByPlayer(db, galaxyId);
    if (missing.size === 0) continue;
    const allNumbers = [...new Set([...missing.values()].flat().map((v) => v.sectorNumber))];
    const facts = await staticFacts(db, galaxyId, allNumbers);

    for (const [playerId, visits] of missing) {
      result.players += 1;
      result.sectors += visits.length;
      const sightings: ChartSightingAt[] = [];
      for (const v of visits) {
        const s = facts.sectors.get(v.sectorNumber);
        if (!s) continue; // a visit to a sector the galaxy no longer has — skip, never invent
        sightings.push({
          sectorNumber: v.sectorNumber,
          detail: "poi",
          seenAt: v.lastVisitedAt.toISOString(),
          region: s.region,
          territory: s.territory,
          gridX: s.gridX,
          gridY: s.gridY,
          links: facts.links.get(v.sectorNumber) ?? [],
          poi: {
            ports: facts.ports.get(v.sectorNumber) ?? 0,
            tradingPosts: facts.posts.get(v.sectorNumber) ?? 0,
            planets: facts.planets.get(v.sectorNumber) ?? 0,
            landmarks: facts.landmarks.get(v.sectorNumber) ?? 0,
          },
          hazards: [...(facts.hazards.get(v.sectorNumber) ?? [])].sort(),
        });
      }
      if (opts.dryRun) {
        result.written += sightings.length;
        continue;
      }
      for (let i = 0; i < sightings.length; i += batchSize) {
        const chunk = sightings.slice(i, i + batchSize);
        await db.transaction(async (tx) => {
          await writeChartSightings(tx as Tx, playerId, chunk);
        });
        result.written += chunk.length;
      }
    }
  }
  return result;
}
