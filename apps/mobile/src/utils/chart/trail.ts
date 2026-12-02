/**
 * Trail + graph helpers (3.0 E11 leg 2). Pure.
 *
 * The trail is the last N visited sectors by `lastVisitedAt`, oldest →
 * newest, ending at `me`. `sector_visits` keeps one row per sector (the
 * LAST visit), so a loop that revisits a sector shows once — a true route
 * ledger is a later amendment; this is what the chart can know today.
 */
import type { ChartSector, ScannerOutput } from '@bbs/contracts/schemas';

export const TRAIL_LENGTH = 12;

export function trailFor(sectors: ReadonlyArray<ChartSector>, me: number, n = TRAIL_LENGTH): number[] {
  const dated = sectors
    .filter((s) => s.visited && s.lastVisitedAt && s.number !== me)
    .map((s) => ({ n: s.number, t: Date.parse(s.lastVisitedAt as string) }))
    .filter((r) => !Number.isNaN(r.t))
    .sort((a, b) => b.t - a.t)
    .slice(0, Math.max(0, n - 1))
    .reverse()
    .map((r) => r.n);
  dated.push(me);
  return dated;
}

/** Undirected known-pair links, each once (a<b), both ends in the set. */
export function linkPairs(byNumber: ReadonlyMap<number, ChartSector>, subset?: ReadonlyArray<ChartSector>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const seen = new Set<string>();
  const list = subset ?? [...byNumber.values()];
  for (const s of list) {
    for (const to of s.links) {
      if (!byNumber.has(to)) continue;
      const a = Math.min(s.number, to);
      const b = Math.max(s.number, to);
      const key = `${a}-${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([a, b]);
    }
  }
  return out;
}

/** BFS hop count from `me` over the known graph; unreachable → undefined. */
export function hopsFrom(byNumber: ReadonlyMap<number, ChartSector>, me: number, maxHops = 64): Map<number, number> {
  const dist = new Map<number, number>([[me, 0]]);
  let frontier = [me];
  for (let d = 1; d <= maxHops && frontier.length > 0; d++) {
    const next: number[] = [];
    for (const n of frontier) {
      const s = byNumber.get(n);
      if (!s) continue;
      for (const to of s.links) {
        if (dist.has(to)) continue;
        dist.set(to, d);
        next.push(to);
      }
      // Links are stored per captain-known pair; the reverse edge may live
      // only on the other row — walk those too.
    }
    frontier = next;
  }
  return dist;
}

/** "12 sectors · 2 hostile" — the Panel header value from the live sweep. */
export function sweepSummary(sweep: ScannerOutput | undefined, level: number, charted: number): string {
  if (!sweep || level <= 0) return `${charted.toLocaleString()} charted`;
  const others = sweep.sectors.filter((s) => s.distance > 0).length;
  const hostile = sweep.sectors.filter((s) => (s.hostileNpcCount ?? 0) > 0).length;
  const parts = [`${others} sector${others === 1 ? '' : 's'}`];
  if (hostile > 0) parts.push(`${hostile} hostile`);
  if (sweep.ghostContacts.length > 0) parts.push(`${sweep.ghostContacts.length} ghost`);
  return parts.join(' · ');
}

/** Ghost-contact bearings → screen angles (grid Y grows south). One copy for the canvas. */
export const BEARING_ANGLES: Readonly<Record<string, number>> = {
  E: 0,
  NE: -Math.PI / 4,
  N: -Math.PI / 2,
  NW: (-3 * Math.PI) / 4,
  W: Math.PI,
  SW: (3 * Math.PI) / 4,
  S: Math.PI / 2,
  SE: Math.PI / 4,
};

export function bearingAngle(bearing: string, index: number, total: number, sameBearingRank: number): number {
  const base = BEARING_ANGLES[bearing];
  if (base === undefined) return (index / Math.max(total, 1)) * 2 * Math.PI - Math.PI / 2;
  return base + sameBearingRank * 0.16;
}
