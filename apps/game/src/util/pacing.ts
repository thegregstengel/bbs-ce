/**
 * Season pacing math for the console Pacing page (#331) — PURE: the router
 * does the reads, this turns window aggregates into the tuning numbers.
 *
 * Inputs are per-player sums over a window of COMPLETED UTC days (today is
 * partial and would drag every rate down), plus the galaxy's pinned curve.
 * The population is tiny (~19 captains), so percentiles are reported next to
 * the raw rows rather than instead of them.
 */
import { XP_SOURCES, xpForLevel, type XpCurve, type XpSource } from "@bbs/domain";

const DAY_MS = 86_400_000;

/** THE turn-spending procedure list — one copy, in domain (the season ladder measures with it too). */
export { TURN_SPENDING_ACTIONS } from "@bbs/domain";

export const ARCHETYPES = ["casual", "regular", "hardcore"] as const;
export type Archetype = (typeof ARCHETYPES)[number];

export interface PacingPlayerInput {
  playerId: string;
  handle: string;
  level: number;
  xp: number;
  joinedAt: Date;
  leftAt: Date | null;
  /** XP gained per source inside the window. */
  gained: Partial<Record<XpSource, number>>;
  /** Turn-spending actions inside the window. */
  actions: number;
}

export interface PacingInput {
  players: PacingPlayerInput[];
  windowDays: number;
  /** Start of the CURRENT UTC day; the window is the `windowDays` days before it. */
  today: Date;
  curve: XpCurve;
  seasonEndAt: Date | null;
}

/** Linear-interpolated percentile (p in [0,1]) of an unsorted list; null when empty. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Days until `xp` reaches `target` at `perDay`, or null when the pace is zero. */
function daysToTarget(xp: number, target: number, perDay: number): number | null {
  if (xp >= target) return 0;
  if (perDay <= 0) return null;
  return Math.ceil((target - xp) / perDay);
}

export function computePacing(input: PacingInput) {
  const today = startOfUtcDay(input.today);
  const windowStart = new Date(today.getTime() - input.windowDays * DAY_MS);
  const maxLevel = input.curve.maxLevel ?? 100;
  const targetXp = xpForLevel(maxLevel, input.curve);
  const dateIn = (days: number | null) => (days === null ? null : new Date(today.getTime() + days * DAY_MS).toISOString().slice(0, 10));
  const seasonDaysLeft = input.seasonEndAt ? Math.max(0, Math.ceil((input.seasonEndAt.getTime() - today.getTime()) / DAY_MS)) : null;

  const rows = input.players
    .map((p) => {
      // Days in the window the captain could have played: a mid-window
      // joiner is measured over their own days, not the whole window.
      const joinedDay = startOfUtcDay(p.joinedAt);
      const from = joinedDay > windowStart ? joinedDay : windowStart;
      const activeDays = Math.max(0, Math.round((today.getTime() - from.getTime()) / DAY_MS));
      const total = XP_SOURCES.reduce((s, src) => s + (p.gained[src] ?? 0), 0);
      const perDay = activeDays > 0 ? total / activeDays : 0;
      const bySource = Object.fromEntries(
        XP_SOURCES.map((src) => [src, activeDays > 0 ? round1((p.gained[src] ?? 0) / activeDays) : 0])
      ) as Record<XpSource, number>;
      let topSource: XpSource | null = null;
      for (const src of XP_SOURCES) {
        if ((p.gained[src] ?? 0) > 0 && (topSource === null || (p.gained[src] ?? 0) > (p.gained[topSource] ?? 0))) topSource = src;
      }
      const days = daysToTarget(p.xp, targetXp, perDay);
      return {
        playerId: p.playerId,
        handle: p.handle,
        level: p.level,
        xp: p.xp,
        left: p.leftAt !== null,
        activeDays,
        windowXp: total,
        xpPerDay: round1(perDay),
        bySource,
        topSource,
        actionsPerDay: activeDays > 0 ? round1(p.actions / activeDays) : 0,
        daysToMax: days,
        projectedMaxDate: dateIn(days),
        reachedMax: p.xp >= targetXp,
        beyondSeasonEnd: days !== null && seasonDaysLeft !== null ? days > seasonDaysLeft : null,
        archetype: null as Archetype | null,
      };
    })
    .filter((r) => r.activeDays > 0);

  // Percentiles over everyone measured — zero-XP captains included: an idle
  // captain IS part of the pace, and dropping them flatters the median.
  const sources = [...XP_SOURCES, "total" as const].map((src) => {
    const vals = rows.map((r) => (src === "total" ? r.xpPerDay : r.bySource[src]));
    return { source: src, median: round1(percentile(vals, 0.5) ?? 0), p90: round1(percentile(vals, 0.9) ?? 0) };
  });

  const windowTotal = rows.reduce((s, r) => s + r.windowXp, 0);
  const tradeTotal = input.players.reduce((s, p) => s + (p.gained.trade ?? 0), 0);

  // Archetypes: terciles by turn-spending actions/day; when the window has no
  // game_log signal at all, fall back to XP/day terciles (and say so).
  const basis: "actions" | "xp" = rows.some((r) => r.actionsPerDay > 0) ? "actions" : "xp";
  const key = (r: (typeof rows)[number]) => (basis === "actions" ? r.actionsPerDay : r.xpPerDay);
  const ranked = [...rows].sort((a, b) => key(a) - key(b) || a.handle.localeCompare(b.handle));
  ranked.forEach((r, i) => {
    r.archetype = ARCHETYPES[Math.min(2, Math.floor((i * 3) / ranked.length))]!;
  });
  const archetypes = ARCHETYPES.map((name) => {
    const members = ranked.filter((r) => r.archetype === name);
    const medXpPerDay = percentile(members.map((r) => r.xpPerDay), 0.5);
    const medXp = percentile(members.map((r) => r.xp), 0.5);
    const days = medXpPerDay === null || medXp === null ? null : daysToTarget(medXp, targetXp, medXpPerDay);
    return {
      name,
      count: members.length,
      handles: members.map((r) => r.handle),
      medianActionsPerDay: medXpPerDay === null ? null : round1(percentile(members.map((r) => r.actionsPerDay), 0.5)!),
      medianXpPerDay: medXpPerDay === null ? null : round1(medXpPerDay),
      projectedMaxDate: dateIn(days),
      /** A fresh L1 captain at this pace: days to climb the whole ladder. */
      fullLadderDays: medXpPerDay && medXpPerDay > 0 ? Math.ceil(targetXp / medXpPerDay) : null,
    };
  });

  return {
    windowDays: input.windowDays,
    windowStart: windowStart.toISOString().slice(0, 10),
    windowEnd: new Date(today.getTime() - DAY_MS).toISOString().slice(0, 10),
    curve: { divisor: input.curve.divisor, maxLevel, targetXp },
    seasonEndAt: input.seasonEndAt?.toISOString() ?? null,
    seasonDaysLeft,
    measured: rows.length,
    windowXp: windowTotal,
    tradeShare: windowTotal > 0 ? tradeTotal / windowTotal : null,
    sources,
    archetypeBasis: basis,
    archetypes,
    players: rows.sort((a, b) => b.xpPerDay - a.xpPerDay || a.handle.localeCompare(b.handle)),
  };
}
