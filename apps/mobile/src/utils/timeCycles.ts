/**
 * Shared time-cycle utility — single source of truth for 4-hour UTC boundaries.
 *
 * Boundaries: 00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC
 *
 * All functions are pure and accept an optional `now` parameter for testing.
 *
 * KEEP IN SYNC with functions/src/utils/timeCycles.ts (identical copy for server).
 */

export const CYCLE_INTERVAL_HOURS = 4;
export const CYCLE_INTERVAL_MS = CYCLE_INTERVAL_HOURS * 60 * 60 * 1000; // 14_400_000
export const DEFAULT_MAX_TURNS = 250;

export interface CycleBoundary {
  currentBoundary: Date;
  nextBoundary: Date;
  msUntilNext: number;
  minutesUntilNext: number;
}

/**
 * Core boundary calculation. Returns the current and next cycle boundaries.
 */
export function getCycleBoundary(now: Date = new Date(), intervalHours: number = CYCLE_INTERVAL_HOURS): CycleBoundary {
  const currentHourBlock = Math.floor(now.getUTCHours() / intervalHours) * intervalHours;

  const currentBoundary = new Date(now);
  currentBoundary.setUTCHours(currentHourBlock, 0, 0, 0);

  const nextBoundary = new Date(currentBoundary);
  nextBoundary.setUTCHours(currentHourBlock + intervalHours, 0, 0, 0);

  const msUntilNext = nextBoundary.getTime() - now.getTime();

  return {
    currentBoundary,
    nextBoundary,
    msUntilNext,
    minutesUntilNext: Math.ceil(msUntilNext / 60_000),
  };
}

/** Returns the next cycle boundary as a Date. */
export function getNextCycleBoundary(now: Date = new Date()): Date {
  return getCycleBoundary(now).nextBoundary;
}

/** Returns the current (start of) cycle boundary as a Date. */
export function getCurrentCycleBoundary(now: Date = new Date()): Date {
  return getCycleBoundary(now).currentBoundary;
}

/** Returns the next cycle boundary as milliseconds since epoch. */
export function getNextCycleBoundaryMs(now: Date = new Date()): number {
  return getNextCycleBoundary(now).getTime();
}

/** Returns the current cycle boundary as milliseconds since epoch. */
export function getCurrentCycleBoundaryMs(now: Date = new Date()): number {
  return getCurrentCycleBoundary(now).getTime();
}

/**
 * Returns true if `timestamp` falls in a previous cycle relative to `now`.
 * Null/undefined timestamps are treated as "never set" → always returns true.
 */
export function isInPreviousCycle(timestamp: Date | null | undefined, now: Date = new Date()): boolean {
  if (!timestamp) return true;
  return timestamp < getCurrentCycleBoundary(now);
}

export interface TurnState {
  shouldReset: boolean;
  daily: number;
  remaining: number;
  lastReset: Date;
  nextReset: Date;
}

/**
 * Calculate the current turn state based on a player's last reset time.
 *
 * Key fix: `nextReset` is ALWAYS freshly computed — never uses a stored value.
 */
export function calculateTurnState(
  lastReset: Date | null | undefined,
  remaining: number,
  maxDaily: number = DEFAULT_MAX_TURNS,
  now: Date = new Date(),
): TurnState {
  const { currentBoundary, nextBoundary } = getCycleBoundary(now);
  const shouldReset = isInPreviousCycle(lastReset, now);

  return {
    shouldReset,
    daily: maxDaily,
    remaining: shouldReset ? maxDaily : remaining,
    lastReset: shouldReset ? now : (lastReset || now),
    nextReset: nextBoundary,
  };
}
