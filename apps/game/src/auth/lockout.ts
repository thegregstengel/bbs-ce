/**
 * Lockout policy for built-in accounts (AUTH_MODE=local): how long an account
 * stops checking passwords after repeated wrong ones.
 *
 * Pure numbers — no clock, no I/O. The database half (the one UPDATE that
 * applies this atomically) is `admitPasswordAttempt` in
 * repos/localAccounts.ts; an integration test holds the two to the same
 * ladder.
 *
 * THE LADDER. Attempts are counted since the last success:
 *
 *     attempts 1-4   no lock (typos)
 *     attempt  5     locked 30 s
 *     attempt  6     1 min
 *     attempt  7     2 min
 *     attempt  8     4 min
 *     attempt  9     8 min
 *     attempt 10+    15 min (the cap)
 *
 * While an account is locked NO password is checked for it — a right one
 * fails exactly like a wrong one — and attempts made during the lock neither
 * count nor extend it. A success resets the count. A lock that ended more
 * than an hour ago is forgotten: the next wrong password is "attempt 1" again.
 *
 * WHAT THIS BUYS, AND WHAT IT COSTS.
 *   - Buys: whatever the number of addresses an attacker has, one account
 *     gets at most 9 guesses in the first 16 minutes and 4 an hour after that
 *     (96 a day). The address-keyed rate bucket (ratelimit.ts) is the first
 *     line; this is the line that does not care about addresses.
 *   - Costs: anyone who knows a login name can keep NEW sign-ins to it
 *     blocked, with four wrong passwords an hour. That is inherent in locking
 *     by account, so the damage is bounded instead:
 *       - only new sign-ins are blocked. Sessions that already exist keep
 *         working and keep refreshing (60 days), so a player who is signed in
 *         does not notice;
 *       - the lock is never longer than 15 minutes, and hammering during it
 *         does not stretch it, so it ends 15 minutes after the attacker stops;
 *       - the login name is not the captain name and is shown nowhere in the
 *         game, so the attacker has to know it first;
 *       - the sysop sees the lock in the console's account list.
 *     Removing the cost entirely needs a way to tell the owner's device from
 *     a stranger's (a device cookie) — a later milestone, not this one.
 */

/** The attempt (counted since the last success) at which locking starts. */
export const LOCKOUT_THRESHOLD = 5;
/** The first lock, in seconds. Each further attempt doubles it. */
export const LOCKOUT_BASE_SECONDS = 30;
/** No lock is ever longer than this. */
export const LOCKOUT_MAX_SECONDS = 15 * 60;
/** A lock that ended this long ago is forgotten: the count starts over. */
export const LOCKOUT_FORGET_MS = 60 * 60 * 1000;

/**
 * Seconds an account is locked once `attempts` password checks have been made
 * since the last success. 0 = not locked.
 */
export function lockoutSeconds(attempts: number): number {
  if (attempts < LOCKOUT_THRESHOLD) return 0;
  // Past 2^20 the cap has long since applied; the clamp only keeps the power small.
  const doublings = Math.min(attempts - LOCKOUT_THRESHOLD, 20);
  return Math.min(LOCKOUT_MAX_SECONDS, LOCKOUT_BASE_SECONDS * 2 ** doublings);
}
