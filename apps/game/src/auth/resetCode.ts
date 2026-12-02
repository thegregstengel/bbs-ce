/**
 * One-time password reset codes for built-in accounts (AUTH_MODE=local) — the
 * way back into an account on a BBS with no email. A sysop issues a code in
 * the console and reads it to the player; the player types it, with their
 * login name and a new password, into `auth.redeemResetCode`.
 *
 * A code looks like this:
 *
 *     K7QF-2MXD-9HTR-4WPA
 *
 * 16 characters from a 32-letter alphabet = 80 random bits, in groups of four
 * so it can be read over a phone. The alphabet is Crockford's base 32: the
 * digits and the letters without I, L, O and U, so no two characters look
 * alike. What a player types is forgiven the obvious slips: case, spaces and
 * dashes are ignored, and I/L are read as 1 and O as 0.
 *
 * Why 80 bits: the code is compared against a plain SHA-256 (it is random,
 * not chosen by a person, so there is nothing a slow hash would add — the
 * same reasoning as the refresh token). 80 bits is far beyond guessing even
 * for someone holding a database dump, and the server allows ten tries.
 *
 * Pure: the caller draws the random bytes.
 */
import { createHash, timingSafeEqual } from "node:crypto";

/** A code is good for a day: long enough for "I'll try it tonight", short enough to matter if it leaks. */
export const RESET_CODE_TTL_MS = 24 * 60 * 60 * 1000;
/** Tries per code, right or wrong. After that the code is dead and the sysop issues another. */
export const RESET_CODE_MAX_ATTEMPTS = 10;
/** Random bytes behind one code: 10 bytes = 80 bits = 16 characters. */
export const RESET_CODE_BYTES = 10;

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHARS = 16;
const CANONICAL_PATTERN = /^[0-9A-HJKMNP-TV-Z]{16}$/;

/** Turn 10 random bytes into the code as it is shown: four groups of four. */
export function formatResetCode(random: Buffer): string {
  if (random.length !== RESET_CODE_BYTES) throw new Error(`a reset code is made from ${RESET_CODE_BYTES} random bytes`);
  // 80 bits read five at a time, most significant first.
  let bits = 0n;
  for (const byte of random) bits = (bits << 8n) | BigInt(byte);
  let chars = "";
  for (let i = CODE_CHARS - 1; i >= 0; i--) chars += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return chars.replace(/(.{4})(?=.)/g, "$1-");
}

/**
 * What a player typed → the one spelling that is hashed, or null when it
 * cannot be a code at all (wrong length, a character outside the alphabet).
 */
export function normalizeResetCode(typed: string): string | null {
  const canonical = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  return CANONICAL_PATTERN.test(canonical) ? canonical : null;
}

/** SHA-256 of a code in its normalised spelling, as the 64 hex characters `auth_reset_codes` stores. */
export function hashResetCode(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex");
}

/** Compare two stored-format hashes without leaking, through timing, how much of them matched. */
export function resetCodeHashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}
