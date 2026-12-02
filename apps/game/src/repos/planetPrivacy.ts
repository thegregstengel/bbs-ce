/**
 * Hidden planet locations (#338) — THE read-path gate.
 *
 * Every surface that hands outbox rows to a client (screens.feed hydrate,
 * live.events tail) runs them through `redactPlanetLocations` before
 * serializing. Public planet stories (domain PLANET_LOCATION_EVENT_TYPES)
 * lose their `sectorNumber` for any viewer who isn't entitled to know where
 * that planet is. The write path stopped putting a sector on public rows;
 * this half is what silences the historic rows still inside feed retention.
 *
 * Entitled = any one of:
 *  - the row is the viewer's own private row;
 *  - the viewer is named in the story (claimer, captor, dispossessed owner);
 *  - the viewer owns the planet now, or is in the current owner's corp;
 *  - the viewer has FOUND the sector (sector_visits — every arrival writes
 *    it; scans only ever return per-sector planet COUNTS, never a planet).
 */
import { and, eq, inArray } from "drizzle-orm";
import { planets, players, sectorVisits, type Db } from "@bbs/db";
import { planetLocationOf, withoutPlanetLocation } from "@bbs/domain";

export type OutboxLikeRow = { eventType: string; playerId: string | null; payload: unknown };

/** Payload keys that name a captain who was party to the story. */
const PARTY_KEYS = ["playerId", "toPlayerId", "fromPlayerId"] as const;

export async function redactPlanetLocations<T extends OutboxLikeRow>(db: Db, viewerPlayerId: string, rows: readonly T[]): Promise<T[]> {
  const located = rows
    .map((row) => ({ row, loc: row.playerId === viewerPlayerId ? null : planetLocationOf(row.eventType, row.payload) }))
    .filter((x): x is { row: T; loc: NonNullable<ReturnType<typeof planetLocationOf>> } => x.loc !== null);
  if (located.length === 0) return [...rows];

  const sectorsAsked = [...new Set(located.map((x) => x.loc.sectorNumber))];
  const planetIds = [...new Set(located.map((x) => x.loc.planetId).filter((id): id is string => id !== null))];

  const [[viewer], visits, owned] = await Promise.all([
    db.select({ corpId: players.corpId }).from(players).where(eq(players.id, viewerPlayerId)).limit(1),
    db
      .select({ sectorNumber: sectorVisits.sectorNumber })
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, viewerPlayerId), inArray(sectorVisits.sectorNumber, sectorsAsked))),
    planetIds.length === 0
      ? Promise.resolve([] as Array<{ id: string; ownerPlayerId: string | null; ownerCorpId: string | null }>)
      : db
          .select({ id: planets.id, ownerPlayerId: planets.ownerPlayerId, ownerCorpId: players.corpId })
          .from(planets)
          .leftJoin(players, eq(players.id, planets.ownerPlayerId))
          .where(inArray(planets.id, planetIds)),
  ]);
  const visited = new Set(visits.map((v: { sectorNumber: number }) => v.sectorNumber));
  const ownerOf = new Map(
    (owned as Array<{ id: string; ownerPlayerId: string | null; ownerCorpId: string | null }>).map((p) => [p.id, p])
  );
  const viewerCorpId = viewer?.corpId ?? null;

  const entitled = (row: T, loc: { planetId: string | null; sectorNumber: number }): boolean => {
    if (visited.has(loc.sectorNumber)) return true;
    const p = row.payload as Record<string, unknown>;
    if (PARTY_KEYS.some((k) => p[k] === viewerPlayerId)) return true;
    const planet = loc.planetId ? ownerOf.get(loc.planetId) : undefined;
    if (!planet?.ownerPlayerId) return false;
    if (planet.ownerPlayerId === viewerPlayerId) return true;
    return viewerCorpId !== null && planet.ownerCorpId === viewerCorpId;
  };

  const redact = new Set(located.filter((x) => !entitled(x.row, x.loc)).map((x) => x.row));
  return rows.map((row) => (redact.has(row) ? { ...row, payload: withoutPlanetLocation(row.payload) } : row));
}

/**
 * The same entitlement, asked per SECTOR instead of per feed row (#373): of
 * `sectorNumbers`, which may this viewer associate with a planet? Found it
 * (sector_visits), or owns / shares a corp with the owner of a planet there.
 * Any other surface that would place a captain on a planet (a landed ship's
 * last-seen sector) asks this before it says where.
 */
export async function entitledPlanetSectors(db: Db, viewerPlayerId: string, sectorNumbers: readonly number[]): Promise<Set<number>> {
  const asked = [...new Set(sectorNumbers)];
  if (asked.length === 0) return new Set();
  const [[viewer], visits] = await Promise.all([
    db.select({ corpId: players.corpId, galaxyId: players.galaxyId }).from(players).where(eq(players.id, viewerPlayerId)).limit(1),
    db
      .select({ sectorNumber: sectorVisits.sectorNumber })
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, viewerPlayerId), inArray(sectorVisits.sectorNumber, asked))),
  ]);
  const entitled = new Set<number>(visits.map((v: { sectorNumber: number }) => v.sectorNumber));
  const rest = asked.filter((n) => !entitled.has(n));
  if (rest.length === 0 || !viewer) return entitled;
  const owned = await db
    .select({ sectorNumber: planets.sectorNumber, ownerPlayerId: planets.ownerPlayerId, ownerCorpId: players.corpId })
    .from(planets)
    .leftJoin(players, eq(players.id, planets.ownerPlayerId))
    .where(and(eq(planets.galaxyId, viewer.galaxyId), inArray(planets.sectorNumber, rest)));
  for (const p of owned) {
    if (p.ownerPlayerId === viewerPlayerId || (viewer.corpId !== null && p.ownerCorpId === viewer.corpId)) entitled.add(p.sectorNumber);
  }
  return entitled;
}
