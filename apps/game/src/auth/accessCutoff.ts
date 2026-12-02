/**
 * Access-token cutoffs for built-in accounts (AUTH_MODE=local) — how
 * "disable this account" and "change the password" take effect at once
 * instead of an hour later.
 *
 * THE PROBLEM. An access token is checked without a database read and is good
 * for an hour (auth/accessToken.ts). Revoking an account's sessions stops its
 * REFRESH tokens at once, but an access token already handed out would keep
 * working until it expires.
 *
 * THE ANSWER. This process keeps a small table in memory: account uid → "the
 * second up to which every access token is refused". The verifier looks the
 * uid up on each request (a Map read — no database query) and refuses a token
 * issued at or before that second. Entries are written when an account is
 * disabled, has its sessions revoked from the console, changes its password,
 * or redeems a reset code. An entry is dropped once every token it could
 * refuse has expired anyway, so the table holds at most the accounts touched
 * in the last hour.
 *
 * Tokens issued AFTER a cutoff must work (the new session `changePassword`
 * hands back, a sign-in straight after a reset). Token times are whole
 * seconds, so "after" would be ambiguous within the cutoff's own second;
 * `notBeforeSeconds` settles it — the issuer dates any new token for that
 * account at least one second past the cutoff.
 *
 * PERSISTENCE ACROSS RESTARTS. Every write path (`changePassword`,
 * `redeemResetCode`, `setAccountDisabled`, `revokeAccountSessions`) also
 * persists `local_accounts.token_not_before`. At boot in `AUTH_MODE=local`,
 * `hydrateAccessCutoffs` loads any cutoff within the access-token lifetime back
 * into this table once, so revocations survive a container restart with zero
 * per-request database overhead.
 *
 * WHAT THIS DOES NOT COVER:
 *   - Sign-out and account deletion do not write a cutoff. Sign-out ends one
 *     session and says nothing about the account's other devices; deletion
 *     must stay retryable with the same token (repos/account.ts), and by then
 *     the game data is already scrubbed.
 *   - It is one process's memory. The self-hosted game is one process; if
 *     that ever changes, this needs a shared store.
 *
 * The clock is an argument everywhere, so every branch is unit-tested with
 * fixed times.
 */
import { ACCESS_TOKEN_TTL_SECONDS } from "./accessToken.js";

export interface AccessCutoffs {
  /** Refuse every access token `uid` was issued up to and including this moment. */
  cut(uid: string, nowMs: number): void;
  /** Record a known cutoff (in whole seconds since the epoch), keeping the later value. */
  record(uid: string, cutoffSeconds: number, nowMs: number): void;
  /** Hydrate unexpired cutoffs loaded from the database at boot. Returns count stored. */
  hydrate(entries: Iterable<{ uid: string; cutoffSeconds: number }>, nowMs: number): number;
  /** Drop all in-memory entries (used by tests simulating a process restart). */
  clear(): void;
  /** Is a token for `uid`, issued at `iatSeconds`, refused? */
  isCut(uid: string, iatSeconds: number, nowMs: number): boolean;
  /** The earliest `iat` (in seconds) a new token for `uid` may carry so that it is NOT refused. */
  notBeforeSeconds(uid: string, nowMs: number): number;
  /** Entries held — for tests. */
  size(): number;
}

export function createAccessCutoffs(): AccessCutoffs {
  /** uid → cutoff, in whole seconds since the epoch. */
  const cutoffs = new Map<string, number>();

  /** A cutoff this old can refuse nothing: every token it covers has expired. */
  const isSpent = (cutoffSeconds: number, nowMs: number) => Math.floor(nowMs / 1000) > cutoffSeconds + ACCESS_TOKEN_TTL_SECONDS;

  /** The live cutoff for `uid`, dropping it if it is spent. */
  function live(uid: string, nowMs: number): number | undefined {
    const cutoff = cutoffs.get(uid);
    if (cutoff === undefined) return undefined;
    if (isSpent(cutoff, nowMs)) {
      cutoffs.delete(uid);
      return undefined;
    }
    return cutoff;
  }

  function sweep(nowMs: number): void {
    for (const [key, cutoff] of cutoffs) if (isSpent(cutoff, nowMs)) cutoffs.delete(key);
  }

  return {
    cut(uid, nowMs) {
      // Sweep while we are here: writes are rare (a console action, a
      // password change), so this keeps the table small without a timer.
      sweep(nowMs);
      // A second cutoff inside the same second must also refuse the token
      // that was dated one second past the first (see notBeforeSeconds), so
      // it lands one second past the previous cutoff, never on it.
      const nowSeconds = Math.floor(nowMs / 1000);
      const previous = cutoffs.get(uid);
      cutoffs.set(uid, previous === undefined ? nowSeconds : Math.max(nowSeconds, previous + 1));
    },
    record(uid, cutoffSeconds, nowMs) {
      sweep(nowMs);
      if (isSpent(cutoffSeconds, nowMs)) return;
      const previous = cutoffs.get(uid);
      cutoffs.set(uid, previous === undefined ? cutoffSeconds : Math.max(previous, cutoffSeconds));
    },
    hydrate(entries, nowMs) {
      sweep(nowMs);
      let loaded = 0;
      for (const entry of entries) {
        if (isSpent(entry.cutoffSeconds, nowMs)) continue;
        const previous = cutoffs.get(entry.uid);
        cutoffs.set(entry.uid, previous === undefined ? entry.cutoffSeconds : Math.max(previous, entry.cutoffSeconds));
        loaded++;
      }
      return loaded;
    },
    clear() {
      cutoffs.clear();
    },
    isCut(uid, iatSeconds, nowMs) {
      const cutoff = live(uid, nowMs);
      return cutoff !== undefined && iatSeconds <= cutoff;
    },
    notBeforeSeconds(uid, nowMs) {
      const cutoff = live(uid, nowMs);
      const nowSeconds = Math.floor(nowMs / 1000);
      return cutoff === undefined ? nowSeconds : Math.max(nowSeconds, cutoff + 1);
    },
    size: () => cutoffs.size,
  };
}

/**
 * The one table of this process. Written by repos/localAccounts.ts (and the
 * console's account actions), read by the local verifier. In firebase mode
 * nothing ever writes to it or reads it.
 */
export const accessCutoffs: AccessCutoffs = createAccessCutoffs();
