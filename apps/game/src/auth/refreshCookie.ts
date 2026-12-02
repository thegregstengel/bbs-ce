/**
 * The refresh-token cookie for built-in accounts (AUTH_MODE=local).
 *
 * The bundled web client is served from the same origin as the API, so its
 * refresh token can live where page scripts cannot reach it:
 *
 *     bbs_refresh=<token>; Path=/trpc; Max-Age=…; HttpOnly; SameSite=Strict [; Secure]
 *
 *   - HttpOnly        — JavaScript cannot read it, so a script injected into
 *                       the page cannot carry the session away.
 *   - SameSite=Strict — the browser sends it only on requests the BBS's own
 *                       pages make. Another site cannot make a visitor's
 *                       browser call `auth.refresh` or `auth.signOut` with it.
 *                       This is also why CORS stays `credentials: false`.
 *   - Path=/trpc      — it goes to the API and nowhere else on the host.
 *   - Secure          — added whenever the request arrived over HTTPS. A BBS
 *                       on plain HTTP (a LAN install) still works; browsers
 *                       refuse a Secure cookie there.
 *
 * Written as plain header strings: one cookie, fixed attributes, no plugin.
 * Pure functions — the caller reads and writes the actual headers.
 */

export const REFRESH_COOKIE_NAME = "bbs_refresh";
export const REFRESH_COOKIE_PATH = "/trpc";

type HeaderValue = string | string[] | undefined;

const FIXED_ATTRIBUTES = `Path=${REFRESH_COOKIE_PATH}; HttpOnly; SameSite=Strict`;

/** The refresh token in a request's `Cookie` header, or null. */
export function readRefreshCookie(cookieHeader: HeaderValue): string | null {
  const header = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!header) return null;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    if (pair.slice(0, eq).trim() !== REFRESH_COOKIE_NAME) continue;
    const value = pair.slice(eq + 1).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

/** `Set-Cookie` value that stores `token` for `maxAgeSeconds`. */
export function serializeRefreshCookie(token: string, opts: { maxAgeSeconds: number; secure: boolean }): string {
  // Our tokens are uuid + "." + base64url — nothing that needs escaping. Refuse
  // anything else rather than emit a header someone could inject into.
  if (!/^[A-Za-z0-9._-]+$/.test(token)) throw new Error("refresh token contains characters a cookie cannot carry");
  const maxAge = Math.max(0, Math.floor(opts.maxAgeSeconds));
  return `${REFRESH_COOKIE_NAME}=${token}; Max-Age=${maxAge}; ${FIXED_ATTRIBUTES}${opts.secure ? "; Secure" : ""}`;
}

/** `Set-Cookie` value that makes the browser drop the cookie. */
export function serializeClearedRefreshCookie(opts: { secure: boolean }): string {
  return `${REFRESH_COOKIE_NAME}=; Max-Age=0; ${FIXED_ATTRIBUTES}${opts.secure ? "; Secure" : ""}`;
}

/**
 * Did this request reach the BBS over HTTPS?
 *
 * The game itself only ever listens on plain HTTP behind a reverse proxy
 * (Caddy, in the image), so the answer is what the proxy says in
 * `X-Forwarded-Proto`. Only the LAST value counts — that is the one our own
 * proxy wrote; anything before it came from the caller. A caller who lies can
 * only change the `Secure` flag on their own cookie.
 */
export function arrivedOverHttps(headers: Record<string, HeaderValue>): boolean {
  const raw = headers["x-forwarded-proto"];
  const joined = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
  const last = joined.split(",").pop()?.trim().toLowerCase();
  return last === "https";
}
