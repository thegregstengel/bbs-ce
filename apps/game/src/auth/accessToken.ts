/**
 * Access tokens for built-in accounts (AUTH_MODE=local): a one-hour JWT signed
 * with Ed25519.
 *
 * Pure — the key and the clock are arguments — so signing, expiry and every
 * rejection path are unit-tested with fixed inputs.
 *
 * WHY `node:crypto` AND NOT A JWT LIBRARY. This server issues exactly one kind
 * of token and is the only thing that ever verifies it: one algorithm, one
 * key, four claims. That needs none of what a JWT library is for (algorithm
 * negotiation, key sets, remote keys), and the parts that are dangerous to get
 * wrong are small enough to read here in full:
 *
 *   - The header is never parsed. A token is accepted only if its first
 *     segment is byte-for-byte the one header this file writes, so there is no
 *     `alg` field for an attacker to choose (`none`, HS256-with-the-public-key
 *     and the rest of that family cannot be expressed).
 *   - The signature is checked BEFORE the payload is parsed, so no JSON an
 *     attacker wrote is ever interpreted.
 *   - Nothing here throws on bad input; every failure is a `reason`.
 *
 * It is a standard JWT (RFC 7519, `alg: EdDSA` per RFC 8037), so any client or
 * tool can decode one to read its expiry.
 *
 * WHAT A TOKEN IS NOT: revocable one by one. Like a Firebase ID token it is
 * checked without a database read and stays good until it expires. Sign-out
 * and account deletion stop the REFRESH token at once; an access token already
 * issued runs out its hour. The one exception is by ACCOUNT, not by token:
 * disabling an account, revoking its sessions from the console or changing its
 * password makes the verifier refuse every token that account was issued
 * before that moment (auth/accessCutoff.ts — an in-memory check, still no
 * database read).
 */
import { sign, verify, type KeyObject } from "node:crypto";
import { LOCAL_SIGN_IN_PROVIDER } from "@bbs/contracts";

/** How long an access token is good for. */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

/** Longest token we will even look at — ours are about 250 characters. */
const MAX_TOKEN_CHARS = 1024;
/** An Ed25519 signature is always 64 bytes. */
const SIGNATURE_BYTES = 64;

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/** The one header this server writes — and the only one it accepts. */
const HEADER_SEGMENT = b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT" }));

export interface AccessTokenClaims {
  /** The account's uid (`l_…`) — becomes `ctx.auth.uid`. */
  sub: string;
  /** Issued at, seconds since the epoch. */
  iat: number;
  /** Expires at, seconds since the epoch. */
  exp: number;
  /** Always "local" — the counterpart of Firebase's `sign_in_provider`. */
  provider: typeof LOCAL_SIGN_IN_PROVIDER;
}

export type AccessTokenFailure = "malformed" | "bad-signature" | "bad-claims" | "expired";

export type AccessTokenResult = { ok: true; claims: AccessTokenClaims } | { ok: false; reason: AccessTokenFailure };

/** Sign an access token for `uid`, valid for ACCESS_TOKEN_TTL_SECONDS from `nowMs`. */
export function signAccessToken(uid: string, privateKey: KeyObject, nowMs: number): { token: string; expiresAt: Date } {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ACCESS_TOKEN_TTL_SECONDS;
  const claims: AccessTokenClaims = { sub: uid, iat, exp, provider: LOCAL_SIGN_IN_PROVIDER };
  const signingInput = `${HEADER_SEGMENT}.${b64url(JSON.stringify(claims))}`;
  // Ed25519 hashes internally, so the digest argument is null.
  const signature = sign(null, Buffer.from(signingInput), privateKey);
  return { token: `${signingInput}.${b64url(signature)}`, expiresAt: new Date(exp * 1000) };
}

function isWholeNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

/** Verify a token against the public key at time `nowMs`. Never throws. */
export function verifyAccessToken(token: string, publicKey: KeyObject, nowMs: number): AccessTokenResult {
  if (token.length > MAX_TOKEN_CHARS) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [header, payload, signature] = parts as [string, string, string];
  if (header !== HEADER_SEGMENT) return { ok: false, reason: "malformed" };

  // Node's base64url decoder skips characters it does not know, so also
  // require that the segment is the canonical encoding of what it decoded to:
  // one signature, one spelling.
  const signatureBytes = Buffer.from(signature, "base64url");
  if (signatureBytes.length !== SIGNATURE_BYTES || b64url(signatureBytes) !== signature) {
    return { ok: false, reason: "malformed" };
  }
  let signatureValid = false;
  try {
    signatureValid = verify(null, Buffer.from(`${header}.${payload}`), publicKey, signatureBytes);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return { ok: false, reason: "bad-signature" };

  // From here on the payload is something THIS server signed.
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad-claims" };
  }
  if (typeof claims !== "object" || claims === null) return { ok: false, reason: "bad-claims" };
  const { sub, iat, exp, provider } = claims as Record<string, unknown>;
  if (typeof sub !== "string" || sub.length === 0) return { ok: false, reason: "bad-claims" };
  if (!isWholeNumber(iat) || !isWholeNumber(exp)) return { ok: false, reason: "bad-claims" };
  if (provider !== LOCAL_SIGN_IN_PROVIDER) return { ok: false, reason: "bad-claims" };

  // Good until, and not including, the second it expires.
  if (Math.floor(nowMs / 1000) >= exp) return { ok: false, reason: "expired" };
  return { ok: true, claims: { sub, iat, exp, provider: LOCAL_SIGN_IN_PROVIDER } };
}
