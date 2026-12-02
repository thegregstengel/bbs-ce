/**
 * Password hashing for built-in accounts (AUTH_MODE=local).
 *
 * scrypt from `node:crypto` — no native module, so the self-hosted image
 * builds the same on amd64 and arm64. Pure: the salt is passed in (the caller
 * draws it from the OS), there is no clock and no I/O, so every branch is
 * unit-testable with fixed inputs.
 *
 * Why this file is in apps/game and not in @bbs/domain: the domain package is
 * bundled into the browser and Android clients, and `node:crypto` does not
 * exist there.
 *
 * STORED FORMAT — the PHC string format, one text column:
 *
 *     $scrypt$ln=15,r=8,p=3$<salt, base64>$<hash, base64>
 *
 * The cost parameters and the salt travel with every hash. Verification reads
 * them from the stored string, never from the constants below, so raising
 * PASSWORD_HASH_PARAMS later changes new hashes only and every old hash keeps
 * verifying.
 */
import { scrypt, timingSafeEqual } from "node:crypto";

export interface ScryptParams {
  /** log2 of scrypt's N (the CPU/memory cost). 15 = 32 MiB per hash with r=8. */
  ln: number;
  /** Block size. */
  r: number;
  /** Parallelisation — how many times the memory-hard pass runs. */
  p: number;
}

/**
 * The cost new hashes are made with: N=2^15, r=8, p=3 — one of the
 * equivalent settings OWASP's Password Storage Cheat Sheet lists as the
 * minimum for scrypt, and among those the one that needs the least memory
 * (32 MiB while hashing; the others trade that for 64 or 128 MiB), because a
 * self-hosted BBS may be running on a 1 GB machine.
 *
 * What it costs: about half a second of one CPU core per sign-up or sign-in
 * on a 2020 laptop (measured: 470 ms on an i7-10610U), and several times that
 * on a small ARM board. That is paid once per sign-in — a session then lasts
 * 60 days — but it is also what an attacker can make the server spend per
 * request. Two things bound that: the address-keyed `auth` rate bucket
 * (ratelimit.ts) and the limit on hashes running at once (hashGate.ts).
 */
export const PASSWORD_HASH_PARAMS: ScryptParams = { ln: 15, r: 8, p: 3 };

/** Bytes of random salt per account. */
export const PASSWORD_SALT_BYTES = 16;
/** Bytes of derived key stored. */
const HASH_BYTES = 32;

/**
 * Ceilings on what a STORED string may ask for. They are far above anything
 * this code writes; they exist so a corrupted or hostile row cannot make
 * verification allocate gigabytes or spin for minutes.
 */
const MAX_LN = 20;
const MAX_R = 32;
const MAX_P = 16;

const PHC_PATTERN = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** PHC strings use standard base64 without the `=` padding. */
function b64(buf: Buffer): string {
  return buf.toString("base64").replace(/=+$/, "");
}

/**
 * The same password typed on two keyboards can arrive as different code
 * points (a composed "é" versus "e" + accent). NFKC makes them one before
 * hashing. Nothing else is touched: no trimming, no case folding.
 */
function normalize(password: string): string {
  return password.normalize("NFKC");
}

function derive(password: string, salt: Buffer, params: ScryptParams, keyLength: number): Promise<Buffer> {
  const N = 2 ** params.ln;
  return new Promise((resolve, reject) => {
    // The async form runs on the libuv thread pool, so a sign-in does not
    // stall every other request for the length of a hash. `maxmem` is raised
    // from Node's 32 MiB default, which N=2^15, r=8 sits exactly on.
    scrypt(normalize(password), salt, keyLength, { N, r: params.r, p: params.p, maxmem: 256 * N * params.r }, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

/** Hash a password with the given salt. Returns the PHC string to store. */
export async function hashPassword(password: string, salt: Buffer, params: ScryptParams = PASSWORD_HASH_PARAMS): Promise<string> {
  if (salt.length < PASSWORD_SALT_BYTES) throw new Error(`password salt must be at least ${PASSWORD_SALT_BYTES} bytes`);
  const hash = await derive(password, salt, params, HASH_BYTES);
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${b64(salt)}$${b64(hash)}`;
}

/** Take a stored PHC string apart. Null for anything that is not one of ours. */
export function parsePasswordHash(stored: string): { params: ScryptParams; salt: Buffer; hash: Buffer } | null {
  const m = PHC_PATTERN.exec(stored);
  if (!m) return null;
  const params: ScryptParams = { ln: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  if (params.ln < 1 || params.ln > MAX_LN || params.r < 1 || params.r > MAX_R || params.p < 1 || params.p > MAX_P) return null;
  const salt = Buffer.from(m[4]!, "base64");
  const hash = Buffer.from(m[5]!, "base64");
  if (salt.length < 8 || hash.length < 16 || hash.length > 64) return null;
  return { params, salt, hash };
}

/**
 * Does this password match the stored hash? False — never a throw — for a
 * stored value that cannot be parsed, so a damaged row reads as "wrong
 * password" rather than a 500. The final comparison is constant-time.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parsePasswordHash(stored);
  if (!parsed) return false;
  const candidate = await derive(password, parsed.salt, parsed.params, parsed.hash.length);
  // Same length by construction (we asked scrypt for hash.length bytes), which
  // timingSafeEqual requires.
  return timingSafeEqual(candidate, parsed.hash);
}
