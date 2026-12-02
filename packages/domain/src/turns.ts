/**
 * Turn cycles — UTC boundaries on a grid anchored at midnight. Two regen
 * regimes ride the season's `turn_costs` config (#337):
 *   - "reset" (design A7, v1 parity): every boundary refills the tank to its
 *     cap; unused turns are discarded.
 *   - "accrue" (banked turns): every boundary ADDS a fixed grant, capped at
 *     the bank cap — so a captain who skips a cycle keeps what they missed.
 * A full reset is just accrual whose grant equals the cap, so ONE function
 * (`calculateTurnState`) owns both: callers pass the grant.
 */

export const DEFAULT_CYCLE_INTERVAL_HOURS = 4;
export const DEFAULT_MAX_TURNS = 250;

export interface CycleBoundary {
  currentBoundary: Date;
  nextBoundary: Date;
  msUntilNext: number;
}

export function getCycleBoundary(now: Date, intervalHours = DEFAULT_CYCLE_INTERVAL_HOURS): CycleBoundary {
  const block = Math.floor(now.getUTCHours() / intervalHours) * intervalHours;
  const currentBoundary = new Date(now);
  currentBoundary.setUTCHours(block, 0, 0, 0);
  const nextBoundary = new Date(currentBoundary);
  nextBoundary.setUTCHours(block + intervalHours, 0, 0, 0);
  return { currentBoundary, nextBoundary, msUntilNext: nextBoundary.getTime() - now.getTime() };
}

/**
 * How many cycle boundaries were crossed between two instants (gap #36) —
 * i.e. how many times the turn tank refilled while the player was away.
 *
 * Boundary-based, not duration-based: a player who left at 03:59 and came
 * back at 04:01 missed exactly one refill, and the naive
 * `elapsed / intervalMs` says zero. Never negative (clock skew, a `since`
 * from the future).
 */
export function refillsBetween(since: Date, now: Date, intervalHours = DEFAULT_CYCLE_INTERVAL_HOURS): number {
  const from = getCycleBoundary(since, intervalHours).currentBoundary.getTime();
  const to = getCycleBoundary(now, intervalHours).currentBoundary.getTime();
  return Math.max(0, Math.round((to - from) / (intervalHours * 3_600_000)));
}

/** True when `timestamp` falls before the current cycle's start (null = never set → true). */
export function isInPreviousCycle(
  timestamp: Date | null | undefined,
  now: Date,
  intervalHours = DEFAULT_CYCLE_INTERVAL_HOURS
): boolean {
  if (!timestamp) return true;
  return timestamp < getCycleBoundary(now, intervalHours).currentBoundary;
}

export interface TurnState {
  /** True when at least one boundary passed since `lastReset` (a regen is due). */
  shouldReset: boolean;
  remaining: number;
  lastReset: Date;
  nextReset: Date;
  /** Boundaries crossed since `lastReset` (0 when none; 1 for a never-set clock). */
  grants: number;
  /** Turns the tank gains at `nextReset` if nothing is spent before then (0 when full). */
  nextGrant: number;
}

/**
 * Lazy turn regeneration. At each boundary crossed since `lastReset` the tank
 * gains `grantPerCycle`, never past `maxTurns` (the cap) and never below 0.
 * `grantPerCycle` defaults to the cap = the classic full reset. Idempotent:
 * applying the result (remaining + lastReset = now) and re-reading in the
 * same cycle grants nothing more.
 */
export function calculateTurnState(
  lastReset: Date | null | undefined,
  remaining: number,
  maxTurns = DEFAULT_MAX_TURNS,
  now: Date = new Date(),
  intervalHours = DEFAULT_CYCLE_INTERVAL_HOURS,
  grantPerCycle: number = maxTurns
): TurnState {
  const { nextBoundary } = getCycleBoundary(now, intervalHours);
  const cap = Math.max(0, maxTurns);
  const grant = Math.max(0, grantPerCycle);
  // Never-set clock = one refill owed (v1: null always resets).
  const grants = lastReset ? refillsBetween(lastReset, now, intervalHours) : 1;
  const shouldReset = grants > 0;
  const current = Math.max(0, remaining);
  const after = shouldReset ? Math.min(cap, current + grants * grant) : current;
  return {
    shouldReset,
    remaining: after,
    lastReset: shouldReset ? now : (lastReset ?? now),
    nextReset: nextBoundary,
    grants,
    nextGrant: Math.max(0, Math.min(grant, cap - after)),
  };
}
