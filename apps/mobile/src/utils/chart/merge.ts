/**
 * Chart merge (starnav-spec v1.0 §3.1): "a row is never downgraded". The
 * store folds every page and every `since` diff through this. Pure.
 *
 *   - resolution facts (detail, seenAt, poi, live, hazards, deployables,
 *     prices, links, region/territory/grid) come from the row with the
 *     HIGHER detail rank; on a tie the NEWER `seenAt` wins;
 *   - visit + ownership facts (visited, visitCount, lastVisitedAt, favorite,
 *     favoriteTag, hasNote, ownedPlanets, corpPlanets, portsHeld) always come
 *     from the incoming row — `sector_visits` is authoritative and the page
 *     is the newer read.
 */
import type { ChartDetail, ChartSector } from '@bbs/contracts/schemas';

export const DETAIL_RANK: Readonly<Record<ChartDetail, number>> = {
  ghost: 0,
  empty: 1,
  poi: 2,
  full: 3,
  scan: 4,
};

function ts(iso: string | null | undefined): number {
  if (!iso) return -1;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? -1 : t;
}

/** The merged row for one sector. */
export function mergeSector(existing: ChartSector | undefined, incoming: ChartSector): ChartSector {
  if (!existing) return incoming;
  const rIn = DETAIL_RANK[incoming.detail];
  const rEx = DETAIL_RANK[existing.detail];
  const incomingWins = rIn > rEx || (rIn === rEx && ts(incoming.seenAt) >= ts(existing.seenAt));
  const res = incomingWins ? incoming : existing;
  return {
    ...res,
    // Grid facts are stable; keep whichever row has them if the winner lacks them.
    gridX: res.gridX ?? incoming.gridX ?? existing.gridX,
    gridY: res.gridY ?? incoming.gridY ?? existing.gridY,
    region: res.region ?? incoming.region ?? existing.region,
    territory: res.territory ?? incoming.territory ?? existing.territory,
    // Links only ever grow (both ends known is the server's rule; union is safe).
    links: unionLinks(existing.links, incoming.links),
    visited: incoming.visited,
    visitCount: incoming.visitCount,
    lastVisitedAt: incoming.lastVisitedAt,
    favorite: incoming.favorite,
    favoriteTag: incoming.favoriteTag,
    hasNote: incoming.hasNote,
    ownedPlanets: incoming.ownedPlanets,
    corpPlanets: incoming.corpPlanets,
    portsHeld: incoming.portsHeld,
  };
}

function unionLinks(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number[] {
  if (a.length === 0) return [...b];
  if (b.length === 0) return [...a];
  const set = new Set<number>(a);
  for (const n of b) set.add(n);
  return [...set].sort((x, y) => x - y);
}

/** Fold a page into the map in place; returns the numbers that changed. */
export function mergeSectors(into: Map<number, ChartSector>, page: ReadonlyArray<ChartSector>): number[] {
  const changed: number[] = [];
  for (const s of page) {
    const prev = into.get(s.number);
    const next = mergeSector(prev, s);
    if (prev !== next) {
      into.set(s.number, next);
      changed.push(s.number);
    }
  }
  return changed;
}
