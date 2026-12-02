/**
 * Chart search (starnav-spec v1.0 §5 / §9 Q5): sector number · name · note ·
 * favorite tag. No server-side search in v1 — the client filters the loaded
 * chart. `ChartSector` carries the tag, the bestowed `name` (leg 1, where the
 * captain was shown it) and a `hasNote` flag but not the note text, so notes
 * arrive through an optional index the screen builds from what it already
 * holds (NavScreen's `sectorNotes`). `index.names` still overrides/extends
 * the row's name (e.g. a name the captain just bestowed, before a refresh).
 */
import type { ChartSector } from '@bbs/contracts/schemas';

export interface ChartSearchIndex {
  /** sector number → bestowed name */
  names?: ReadonlyMap<number, string>;
  /** sector number → the captain's note text */
  notes?: ReadonlyMap<number, string>;
}

/** The sector's bestowed name: the index wins (fresher), else the chart row's. */
export function nameOf(sector: ChartSector, index?: ChartSearchIndex): string | null {
  return index?.names?.get(sector.number) ?? sector.name ?? null;
}

export function normalizeQuery(q: string): string {
  return q.trim().toLowerCase();
}

/** Does this sector match the query under the §5 fields? */
export function matchesSearch(sector: ChartSector, query: string, index?: ChartSearchIndex): boolean {
  const q = normalizeQuery(query);
  if (!q) return false;
  if (/^\d+$/.test(q)) {
    if (String(sector.number).startsWith(q)) return true;
  } else if (/^#\d+$/.test(q)) {
    return String(sector.number) === q.slice(1);
  }
  if (sector.favoriteTag && sector.favoriteTag.toLowerCase().includes(q)) return true;
  const name = nameOf(sector, index);
  if (name && name.toLowerCase().includes(q)) return true;
  const note = index?.notes?.get(sector.number);
  if (note && note.toLowerCase().includes(q)) return true;
  return false;
}

/**
 * Matching sector numbers, best first: an exact number beats a prefix, a
 * name beats a tag beats a note; ties by number.
 */
export function searchChart(sectors: ReadonlyArray<ChartSector>, query: string, index?: ChartSearchIndex, limit = 50): number[] {
  const q = normalizeQuery(query);
  if (!q) return [];
  const scored: Array<{ n: number; score: number }> = [];
  for (const s of sectors) {
    if (!matchesSearch(s, query, index)) continue;
    let score = 0;
    if (String(s.number) === q || `#${s.number}` === q) score = 100;
    else if (/^\d+$/.test(q) && String(s.number).startsWith(q)) score = 60;
    const name = nameOf(s, index)?.toLowerCase();
    if (name?.includes(q)) score = Math.max(score, name.startsWith(q) ? 90 : 80);
    if (s.favoriteTag?.toLowerCase().includes(q)) score = Math.max(score, 70);
    if (index?.notes?.get(s.number)?.toLowerCase().includes(q)) score = Math.max(score, 50);
    scored.push({ n: s.number, score });
  }
  scored.sort((a, b) => b.score - a.score || a.n - b.n);
  return scored.slice(0, limit).map((r) => r.n);
}

/**
 * Chart search filters (E11 leg 4, THE SWITCH): the retired Explored Sectors
 * sheet's chips ("Starred / has port / has planet …") and the Favorites
 * sheet's "★ only" live here now. One filter at a time; it narrows the
 * search, or — with an empty query — IS the result set.
 */
export type ChartFilter = 'starred' | 'port' | 'planet' | 'landmark' | 'note';

export const CHART_FILTERS: ReadonlyArray<{ id: ChartFilter; label: string }> = [
  { id: 'starred', label: '★ only' },
  { id: 'port', label: 'Has port' },
  { id: 'planet', label: 'Has planet' },
  { id: 'landmark', label: 'Has landmark' },
  { id: 'note', label: '✎ Noted' },
];

export function passesFilter(sector: ChartSector, filter: ChartFilter | null | undefined): boolean {
  switch (filter) {
    case null:
    case undefined:
      return true;
    case 'starred':
      return sector.favorite;
    case 'port':
      return (sector.poi?.ports ?? 0) > 0 || (sector.poi?.tradingPosts ?? 0) > 0;
    case 'planet':
      return (sector.poi?.planets ?? 0) > 0 || sector.ownedPlanets > 0 || sector.corpPlanets > 0;
    case 'landmark':
      return (sector.poi?.landmarks ?? 0) > 0;
    case 'note':
      return sector.hasNote;
  }
}

/** Filter-only result cap: enough for a 232-star captain, still a bounded highlight set. */
export const FILTER_RESULT_LIMIT = 500;

/**
 * Query + filter. No query: every sector passing the filter (by number);
 * no filter: plain `searchChart`; both: the query's ranking over the filtered set.
 */
export function findInChart(
  sectors: ReadonlyArray<ChartSector>,
  query: string,
  filter: ChartFilter | null,
  index?: ChartSearchIndex,
): number[] {
  if (!filter) return searchChart(sectors, query, index);
  const pool = sectors.filter((s) => passesFilter(s, filter));
  if (!normalizeQuery(query)) return pool.map((s) => s.number).sort((a, b) => a - b).slice(0, FILTER_RESULT_LIMIT);
  return searchChart(pool, query, index);
}

/**
 * A search/filter result as a tappable chip (#579): "★ 73 · mining" — the
 * star when favorited, the number, then the captain's tag, else the bestowed
 * name. The strip of these is the Favorites list on every platform (the
 * retired Favorites sheet's rows), so a result is reachable without hitting
 * its dot on the canvas.
 */
export function resultLabel(n: number, sector: ChartSector | undefined, index?: ChartSearchIndex): string {
  const star = sector?.favorite ? '★ ' : '';
  const extra = sector ? sector.favoriteTag?.trim() || nameOf(sector, index) : null;
  return `${star}${n}${extra ? ` · ${extra}` : ''}`;
}

/** How many result chips the strip renders (the ▸ counter still walks them all). */
export const RESULT_STRIP_LIMIT = 60;
