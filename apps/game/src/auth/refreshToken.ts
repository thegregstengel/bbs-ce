/**
 * Refresh tokens for built-in accounts (AUTH_MODE=local).
 *
 * A refresh token is what lets a client get a new one-hour access token
 * without asking for the password again. It is opaque to clients and looks
 * like this:
 *
 *     <session id>.<secret>
 *
 *   - session id — the `auth_sessions` row (a uuid). Not a secret by itself.
 *   - secret     — 32 random bytes (256 bits), base64url. The database stores
 *                  only its SHA-256.
 *
 * Why SHA-256 and not a slow password hash: the secret is 256 random bits,
 * not something a person chose, so there is nothing to guess faster.
 *
 * Why the session id rides in the token: every refresh REPLACES the secret
 * (rotation). When a token arrives whose session exists but whose secret is
 * not the current one, it is a token that was already used — a copy is in two
 * places — and the session can be shut. Looking sessions up by the hash alone
 * could not tell that case from a random string.
 *
 * Pure: the caller draws the random bytes.
 */
import { createHash } from "node:crypto";

/** A session ends 60 days after its last refresh. */
export const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000;
export const REFRESH_SECRET_BYTES = 32;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** SHA-256 of the secret, as the 64 hex characters `auth_sessions` stores. */
export function hashRefreshSecret(secret: Buffer): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** Put a session id and its secret together into the token a client holds. */
export function formatRefreshToken(sessionId: string, secret: Buffer): string {
  if (secret.length !== REFRESH_SECRET_BYTES) throw new Error(`refresh secret must be ${REFRESH_SECRET_BYTES} bytes`);
  return `${sessionId}.${secret.toString("base64url")}`;
}

/**
 * Take a presented token apart. Null for anything that is not shaped like one
 * of ours — in particular the session id is checked to be a uuid HERE, so a
 * junk value never reaches a uuid column and turns into a database error.
 */
export function parseRefreshToken(token: string): { sessionId: string; secretHash: string } | null {
  const dot = token.indexOf(".");
  if (dot === -1) return null;
  const sessionId = token.slice(0, dot);
  const encoded = token.slice(dot + 1);
  if (!UUID_PATTERN.test(sessionId)) return null;
  const secret = Buffer.from(encoded, "base64url");
  // Length AND canonical spelling: the decoder skips characters it does not
  // know, and one secret should have exactly one accepted form.
  if (secret.length !== REFRESH_SECRET_BYTES || secret.toString("base64url") !== encoded) return null;
  return { sessionId, secretHash: hashRefreshSecret(secret) };
}
