/**
 * Label density by zoom (3.0 E11 leg 2). A 16k-sector chart cannot label
 * everything; the budget shrinks as the zoom does and the interesting
 * sectors win the slots: me, the sweep, favorites, ports, planets, notes.
 */
import type { ChartSector } from '@bbs/contracts/schemas';
import { lodFor } from './projection';

export type LabelDensity = 'none' | 'sparse' | 'all';

export function labelDensity(zoom: number): LabelDensity {
  const lod = lodFor(zoom);
  if (lod === 'dots') return 'none';
  if (lod === 'nodes') return 'sparse';
  return 'all';
}

/** Max labels drawn at once — a hard ceiling for the SVG text count. */
export const LABEL_CAP = 90;

/** Priority: higher labels first. */
export function labelPriority(s: ChartSector, me: number, sweep: ReadonlySet<number>): number {
  let p = 0;
  if (s.number === me) p += 100;
  if (sweep.has(s.number)) p += 40;
  if (s.favorite) p += 30;
  if (s.hasNote) p += 20;
  if (s.name) p += 14;
  if (s.ownedPlanets > 0 || s.corpPlanets > 0 || s.portsHeld > 0) p += 20;
  if ((s.poi?.ports ?? 0) > 0) p += 12;
  if ((s.poi?.planets ?? 0) > 0) p += 6;
  if (s.visited) p += 2;
  return p;
}

/**
 * The sectors (of those on screen) that get a number label at this zoom.
 * 'sparse' labels only the priority ones (p ≥ 12) up to the cap; 'all'
 * labels everything up to the cap, priority first.
 */
export function pickLabels(visible: ReadonlyArray<ChartSector>, zoom: number, me: number, sweep: ReadonlySet<number>, cap = LABEL_CAP): Set<number> {
  const density = labelDensity(zoom);
  const out = new Set<number>();
  if (density === 'none') return out;
  const ranked = visible
    .map((s) => ({ n: s.number, p: labelPriority(s, me, sweep) }))
    .filter((r) => density === 'all' || r.p >= 12)
    .sort((a, b) => b.p - a.p || a.n - b.n);
  for (const r of ranked) {
    if (out.size >= cap) break;
    out.add(r.n);
  }
  return out;
}

/** Longest bestowed name drawn beside a number before it is clipped with "…". */
export const LABEL_NAME_MAX = 14;

/**
 * The label text: the number, plus the bestowed name at the detail LOD
 * ("412 · Haven") — a name only arrives where the captain was shown it.
 */
export function labelText(sector: Pick<ChartSector, 'number' | 'name'>, detail: boolean): string {
  const name = detail ? sector.name?.trim() : null;
  if (!name) return String(sector.number);
  const clipped = name.length > LABEL_NAME_MAX ? `${name.slice(0, LABEL_NAME_MAX - 1)}…` : name;
  return `${sector.number} · ${clipped}`;
}
