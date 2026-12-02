/**
 * The one-time SETUP CODE of an unclaimed self-hosted server (plan §6.1).
 *
 * A fresh self-hosted BBS has no owner. Whoever can read the server's log —
 * the sysop — finds one line in it:
 *
 *     BBS SETUP — open http://<this host>/admin/setup and enter code  K7QF-2MXD-9HTR-4WPA
 *
 * and trades that code (`setup.claim`) for the first owner account. Nobody
 * else can: the code is the only way in over the network.
 *
 * THE CODE is the reset-code format (auth/resetCode.ts): 16 characters from
 * a 32-letter alphabet with no look-alikes = 80 random bits, typed in groups
 * of four; case, spaces and dashes are forgiven. Only its SHA-256 is kept (the
 * `setup_code` table — see there for why a row and not memory).
 *
 * WHAT STANDS BETWEEN THE CODE AND SOMEONE GUESSING:
 *   1. 80 bits. There is nothing to guess at.
 *   2. the address-keyed `auth` rate bucket (ratelimit.ts): 10 tries a minute
 *      per client address, shared with sign-in.
 *   3. SETUP_CODE_MAX_ATTEMPTS, counted in the database BEFORE the code is
 *      compared, whoever is asking: after that many tries the code is dead
 *      and only a new one works (restart the server, or `bbs setup-code`).
 *      So even a guesser with unlimited addresses gets a fixed, tiny number
 *      of tries per code.
 *
 * THE COST OF (3): anyone who can reach an unclaimed server can use up the
 * code's tries and make the sysop fetch a new one. They cannot claim. It is
 * the same trade as the account lockout, and the answer is the same: it is
 * bounded, it costs the attacker a request per try, and the sysop has two
 * ways through that need no code at all — the unattended variables
 * (selfhost/unattended.ts) and not exposing the port until the claim is done.
 *
 * The code is LOGGED ONCE, by `setupCodeLogLine` below, and appears nowhere
 * else: no API returns it, no audit row holds it (in clear or hashed), and
 * request logs never contain request bodies.
 *
 * Pure: the caller draws the random bytes and owns the database.
 */
import { RESET_CODE_BYTES, formatResetCode, hashResetCode, normalizeResetCode } from "./resetCode.js";

/** Tries per code, right or wrong, from everyone together. Then the code is dead. */
export const SETUP_CODE_MAX_ATTEMPTS = 50;
/** Random bytes behind one code — the reset code's 80 bits. */
export const SETUP_CODE_BYTES = RESET_CODE_BYTES;

/** The log line's `msg` starts with this, and its `event` field is SETUP_CODE_LOG_EVENT — for anything that greps the log. */
export const SETUP_CODE_LOG_PREFIX = "BBS SETUP — ";
export const SETUP_CODE_LOG_EVENT = "setup.code";

/** Random bytes → the code as shown, and the hash that is stored. */
export function makeSetupCode(random: Buffer): { code: string; codeHash: string } {
  const code = formatResetCode(random);
  // Hash the spelling a typed code is reduced to — the same function the
  // claim uses, so the two cannot drift apart.
  return { code, codeHash: hashResetCode(normalizeResetCode(code)!) };
}

/** What someone typed → the hash to look for, or null when it cannot be a code at all. */
export function hashTypedSetupCode(typed: string): string | null {
  const canonical = normalizeResetCode(typed);
  return canonical ? hashResetCode(canonical) : null;
}

/**
 * The one line that tells the sysop the code. `<this host>` is literal: the
 * game does not know the address the sysop's browser will use.
 */
export function setupCodeLogLine(code: string): string {
  return `${SETUP_CODE_LOG_PREFIX}open http://<this host>/admin/setup and enter code  ${code}`;
}
