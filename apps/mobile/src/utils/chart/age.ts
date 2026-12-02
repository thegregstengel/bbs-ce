/**
 * Intel age (starnav-spec v1.0 §3.3): four bands, rendered as opacity on the
 * LIVE layers only. Static facts (links, POI counts, region) never fade.
 * Pure — the clock is an argument.
 */
export type AgeBand = 'fresh' | 'today' | 'week' | 'old' | 'unknown';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

export function ageBand(iso: string | null | undefined, now: number): AgeBand {
  if (!iso) return 'unknown';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'unknown';
  const age = Math.max(0, now - t);
  if (age < HOUR) return 'fresh';
  if (age < DAY) return 'today';
  if (age < WEEK) return 'week';
  return 'old';
}

/** Opacity per band — fresh reads as live, old as a memory. */
export const AGE_OPACITY: Readonly<Record<AgeBand, number>> = {
  fresh: 1,
  today: 0.75,
  week: 0.5,
  old: 0.3,
  unknown: 0.3,
};

export function ageOpacity(iso: string | null | undefined, now: number): number {
  return AGE_OPACITY[ageBand(iso, now)];
}

/** "just now" · "12 min ago" · "3 h ago" · "2 d ago" · "3 wk ago" — the label beside an aged fact. */
export function formatAge(iso: string | null | undefined, now: number): string {
  if (!iso) return 'never';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'never';
  const age = Math.max(0, now - t);
  const min = Math.floor(age / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d} d ago`;
  const w = Math.floor(d / 7);
  if (w < 9) return `${w} wk ago`;
  return `${Math.floor(d / 30)} mo ago`;
}

export const AGE_BAND_LABELS: Readonly<Record<AgeBand, string>> = {
  fresh: '< 1 h',
  today: 'today',
  week: 'this week',
  old: 'older',
  unknown: 'undated',
};
