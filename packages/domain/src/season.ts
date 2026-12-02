/**
 * Season lifecycle knobs — PURE.
 *
 * Today this is the season-ending countdown (v1
 * `functions/src/season/seasonCountdownSystem.ts`): a season end wipes
 * everything but cosmetic prestige, so a player who is not staring at the
 * in-app countdown deserves warning shots in the galaxy feed.
 *
 * v1 hard-coded 7d / 3d / 24h / 1h. Here they are `season` game_config
 * knobs (defaults-fallback accessor) so a two-day test season can tighten
 * them without a deploy.
 */

export interface SeasonWarningThreshold {
  /**
   * Stable ledger identity of this warning — the exactly-once key. Changing
   * a key on a live season re-arms that warning, so don't.
   */
  key: string;
  /** How long before `endAt` the warning fires. */
  hoursBefore: number;
  /** Player-facing remaining-time phrase; the client's copy falls back to it. */
  label: string;
}

export interface SeasonConfig {
  /** Countdown warnings, loosest first. Empty = the feature is off. */
  warningThresholds: SeasonWarningThreshold[];
  /**
   * Idle-enrollment reaper (2026-08-29 bot/bounce hygiene): a never-touched
   * enrollment (zero XP, empty stats, no bank, no corp) older than this many
   * days is DELETED on the daily tick, freeing its seat — a deleted pristine
   * row costs its owner nothing (they can simply join again; a LEFT row
   * would be a permanent ALREADY_PARTICIPATED lockout). 0 = off. Optional
   * on the wire — stored configs predating the knob fall back to
   * DEFAULT_IDLE_REAP_DAYS (same shape as items' shipCloakHours).
   */
  idleReapDays?: number;
}

/** The reaper default: pristine for 3 days = the seat goes back. */
export const DEFAULT_IDLE_REAP_DAYS = 3;

/** v1 parity: 7 days, 3 days, 24 hours, the final hour. */
export const DEFAULT_SEASON_CONFIG: SeasonConfig = {
  warningThresholds: [
    { key: "7d", hoursBefore: 168, label: "7 days" },
    { key: "3d", hoursBefore: 72, label: "3 days" },
    { key: "24h", hoursBefore: 24, label: "24 hours" },
    { key: "1h", hoursBefore: 1, label: "1 hour" },
  ],
  idleReapDays: DEFAULT_IDLE_REAP_DAYS,
};

const KEY_RE = /^[a-z0-9_-]{1,24}$/i;

export function validateSeasonConfig(config: SeasonConfig): string[] {
  const errors: string[] = [];
  if (
    config.idleReapDays !== undefined &&
    (!Number.isInteger(config.idleReapDays) || config.idleReapDays < 0 || config.idleReapDays > 90)
  ) {
    errors.push(`idleReapDays must be an integer 0–90 (0 = off), got ${String(config.idleReapDays)}`);
  }
  const thresholds = config.warningThresholds;
  if (!Array.isArray(thresholds)) return ["warningThresholds must be an array"];
  const seenKeys = new Set<string>();
  const seenHours = new Set<number>();
  for (const t of thresholds) {
    if (!t || typeof t !== "object") {
      errors.push("warningThresholds entries must be objects");
      continue;
    }
    if (typeof t.key !== "string" || !KEY_RE.test(t.key)) errors.push(`threshold key invalid: ${String(t.key)}`);
    else if (seenKeys.has(t.key)) errors.push(`duplicate threshold key: ${t.key}`);
    else seenKeys.add(t.key);
    if (typeof t.hoursBefore !== "number" || !Number.isFinite(t.hoursBefore) || t.hoursBefore <= 0 || t.hoursBefore > 8_760) {
      errors.push(`threshold ${t.key ?? "?"}: hoursBefore must be a number in (0, 8760]`);
    } else if (seenHours.has(t.hoursBefore)) {
      errors.push(`duplicate threshold hoursBefore: ${t.hoursBefore}`);
    } else {
      seenHours.add(t.hoursBefore);
    }
    if (typeof t.label !== "string" || t.label.trim().length === 0) errors.push(`threshold ${t.key ?? "?"}: label is required`);
  }
  return errors;
}

export interface SeasonWarningDecision {
  /**
   * The ONE warning to post now: the tightest crossed threshold that has
   * not fired. One announcement per evaluation — a tick that arrives late
   * (or a season created inside a threshold window) must not dump the whole
   * countdown into the feed at once.
   */
  announce: SeasonWarningThreshold | null;
  /**
   * Thresholds to record as fired WITHOUT posting: crossed but stale (a
   * tighter warning is going out instead) or longer than the season itself
   * ("7 days remain" on a 2-day season). Recording them is what keeps the
   * next run from posting nonsense.
   */
  suppress: string[];
}

const HOUR_MS = 3_600_000;

/**
 * Which countdown warning (if any) is due for one season — PURE.
 *
 * A threshold is *crossed* when the remaining time has fallen to or below
 * it. Crossed-and-unfired thresholds resolve as: announce the tightest,
 * suppress the rest. A threshold at least as long as the whole season is
 * never announced (it would fire the instant the season opened).
 */
export function dueSeasonWarnings(input: {
  /** Season start — `startAt ?? createdAt`. Null = no length guard. */
  startAt: Date | null;
  endAt: Date;
  now: Date;
  /** Threshold keys already in the ledger (announced OR suppressed). */
  fired: readonly string[];
  config?: SeasonConfig;
}): SeasonWarningDecision {
  const config = input.config ?? DEFAULT_SEASON_CONFIG;
  const fired = new Set(input.fired);
  const remaining = input.endAt.getTime() - input.now.getTime();
  const pending = config.warningThresholds.filter((t) => !fired.has(t.key));
  // Past the end there is nothing left to warn about — burn every unfired
  // key so a late sweep can't announce a countdown for a dead season.
  if (remaining <= 0) return { announce: null, suppress: pending.map((t) => t.key) };

  const durationMs = input.startAt ? input.endAt.getTime() - input.startAt.getTime() : Number.POSITIVE_INFINITY;
  const crossed = pending.filter((t) => remaining <= t.hoursBefore * HOUR_MS).sort((a, b) => a.hoursBefore - b.hoursBefore);
  const announce = crossed.find((t) => t.hoursBefore * HOUR_MS < durationMs) ?? null;
  return { announce, suppress: crossed.filter((t) => t !== announce).map((t) => t.key) };
}

// ---------------------------------------------------------------------------
// Season progress (gap #30) — "Day 12 of 30", PURE.
// ---------------------------------------------------------------------------

export interface SeasonProgress {
  /** 1-based day the season is on. Clamped to ≥1, and to totalDays when known. */
  dayNumber: number;
  /** Planned length in whole days; null when the season is open-ended. */
  totalDays: number | null;
  /** ms until endAt (never negative); null when open-ended. */
  msRemaining: number | null;
}

/**
 * Where a season stands right now — the leaderboard header's "Day N of M".
 *
 * Day 1 is the calendar of the FIRST 24h, not day 0: a player who joins an
 * hour after the doors open is on day one of the season, and v1's header
 * said so. `totalDays` rounds the planned length so a 30-day season that
 * started at 14:03 does not read "Day 12 of 29".
 */
export function seasonProgress(input: { startAt: Date | null; endAt: Date | null; now: Date }): SeasonProgress {
  const DAY_MS = 86_400_000;
  const elapsed = input.startAt ? input.now.getTime() - input.startAt.getTime() : 0;
  const totalDays =
    input.startAt && input.endAt
      ? Math.max(1, Math.round((input.endAt.getTime() - input.startAt.getTime()) / DAY_MS))
      : null;
  let dayNumber = Math.max(1, Math.floor(Math.max(0, elapsed) / DAY_MS) + 1);
  if (totalDays !== null) dayNumber = Math.min(dayNumber, totalDays);
  return {
    dayNumber,
    totalDays,
    msRemaining: input.endAt ? Math.max(0, input.endAt.getTime() - input.now.getTime()) : null,
  };
}

/**
 * Liquid net worth is a targeting signal, so no board ever publishes the
 * exact figure: values are bucketed to two significant figures (ordering
 * still uses the real number, server-side). ONE copy — the in-game
 * leaderboard and the public site snapshot both read it.
 */
export function bucketedCredits(value: number): number {
  if (value <= 0) return 0;
  const magnitude = Math.pow(10, Math.max(0, Math.floor(Math.log10(value)) - 1));
  return Math.floor(value / magnitude) * magnitude;
}
