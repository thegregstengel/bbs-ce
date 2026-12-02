/**
 * Built-in accounts — the wire contract of the `auth.*` router (self-contained
 * BBS plan §4). Browser-safe (zod only): it reaches clients through
 * "@bbs/contracts/schemas" like every other schema.
 *
 * The game signs players in one of two ways, fixed per deployment by the
 * server's `AUTH_MODE`:
 *   - `firebase` (the hosted game, and the default): the client signs in with
 *     Firebase and none of these procedures except `auth.methods` is usable —
 *     they answer PRECONDITION_FAILED.
 *   - `local` (a self-hosted BBS): login name + password, tokens signed by the
 *     game itself.
 *
 * The rules a sign-up form needs (lengths, the login-name pattern) are the
 * constants below — ONE copy, read by the server's checks and by any client.
 */
import { z } from "zod";

export const AUTH_MODES = ["firebase", "local"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

/** `RequestContext.auth.signInProvider` for a built-in account. */
export const LOCAL_SIGN_IN_PROVIDER = "local";

// ---------------------------------------------------------------------------
// Login name — what a player types to sign in. NOT the captain name: the
// captain name is chosen at `player.bootstrap` and renamed as today; the login
// name is fixed for the life of the account.
// ---------------------------------------------------------------------------

export const LOGIN_NAME_MIN_LENGTH = 3;
export const LOGIN_NAME_MAX_LENGTH = 24;
/**
 * The stored form: lower-case letters, digits, `_` and `-`. The server
 * lower-cases what the player typed before testing it, so `Vega` and `vega`
 * are the same login. `local_accounts` carries the same rule as a CHECK.
 */
export const LOGIN_NAME_PATTERN = /^[a-z0-9_-]{3,24}$/;

/** Trim + lower-case: the one normalisation applied before any lookup or insert. */
export function normalizeLoginName(raw: string): string {
  return raw.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Password — length only, no composition rules (plan §4.2).
// ---------------------------------------------------------------------------

/** Counted in characters (Unicode code points), not bytes. */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

/** Characters as a person counts them — an emoji is one, not two. */
export function passwordLength(password: string): number {
  return Array.from(password).length;
}

// ---------------------------------------------------------------------------
// Refresh-token transport.
//   cookie (default) — the server sets an HttpOnly, SameSite=Strict cookie
//                      scoped to /trpc; the page's scripts never see the
//                      token. For the bundled web client, same origin only.
//   body             — the token is returned in the response and sent back in
//                      the request input. For clients that are not browsers
//                      (plan §8.2); the client is responsible for storing it.
// ---------------------------------------------------------------------------

export const REFRESH_TOKEN_TRANSPORTS = ["cookie", "body"] as const;
export type RefreshTokenTransport = (typeof REFRESH_TOKEN_TRANSPORTS)[number];
const refreshTransportField = z.enum(REFRESH_TOKEN_TRANSPORTS).optional();

/** Upper bound on a refresh token's length on the wire (real ones are 80). */
const REFRESH_TOKEN_MAX_CHARS = 200;

// Zod bounds here are deliberately loose — they cap the payload. The exact
// rules above are applied by the router, which answers with a sentence a
// sign-up form can show instead of a zod issue list.
const loginNameField = z.string().min(1).max(64);
// `.max()` counts UTF-16 units and a character is at most two of them, so
// this admits every password of PASSWORD_MAX_LENGTH characters.
const passwordField = z.string().min(1).max(PASSWORD_MAX_LENGTH * 2);

export const authMethodsOutput = z.object({
  mode: z.enum(AUTH_MODES),
  /**
   * What built-in accounts support on this server. `null` in firebase mode:
   * nothing else on this router is usable there.
   */
  local: z
    .object({
      /** Whether `auth.signUp` accepts new accounts. */
      signUp: z.boolean(),
      loginName: z.object({ minLength: z.number().int(), maxLength: z.number().int() }),
      password: z.object({ minLength: z.number().int(), maxLength: z.number().int() }),
      refreshTransports: z.array(z.enum(REFRESH_TOKEN_TRANSPORTS)),
      /**
       * Present (and true) only when sign-up needs the sysop's invite code:
       * send it as `auth.signUp`'s `inviteCode`. Absent otherwise — so the
       * three sign-up policies read as: open = `signUp` true; invite code =
       * `signUp` true + this; closed = `signUp` false.
       */
      inviteCodeRequired: z.literal(true).optional(),
    })
    .nullable(),
});
export type AuthMethodsOutput = z.infer<typeof authMethodsOutput>;

export const authSignUpInput = z.object({
  loginName: loginNameField,
  password: passwordField,
  refreshTransport: refreshTransportField,
  /**
   * The sysop's invite code, when `auth.methods` says one is required.
   * Ignored when it is not. Loose bound on purpose (a payload cap): a wrong
   * code and a missing one get the same answer from the server.
   */
  inviteCode: z.string().max(200).optional(),
});
export type AuthSignUpInput = z.infer<typeof authSignUpInput>;

export const authSignInInput = z.object({
  loginName: loginNameField,
  password: passwordField,
  refreshTransport: refreshTransportField,
});
export type AuthSignInInput = z.infer<typeof authSignInInput>;

/**
 * `refresh` and `signOut` name the session by its refresh token. With the
 * `cookie` transport the server reads the cookie and `refreshToken` is
 * ignored; with `body` the client sends it here.
 */
export const authRefreshInput = z.object({
  refreshTransport: refreshTransportField,
  refreshToken: z.string().min(1).max(REFRESH_TOKEN_MAX_CHARS).optional(),
});
export type AuthRefreshInput = z.infer<typeof authRefreshInput>;

export const authSignOutInput = authRefreshInput;
export type AuthSignOutInput = z.infer<typeof authSignOutInput>;

/** What `signUp`, `signIn` and `refresh` all answer with: a usable session. */
export const authSessionOutput = z.object({
  uid: z.string(),
  loginName: z.string(),
  /** Send as `Authorization: Bearer <accessToken>` (WS: connectionParams.token). */
  accessToken: z.string(),
  /** ISO time after which the access token is refused — refresh before it. */
  accessTokenExpiresAt: z.string(),
  /** The new refresh token with the `body` transport; `null` when it went into the cookie. */
  refreshToken: z.string().nullable(),
  refreshTokenExpiresAt: z.string(),
});
export type AuthSessionOutput = z.infer<typeof authSessionOutput>;

export const authSignOutOutput = z.object({ signedOut: z.literal(true) });
export type AuthSignOutOutput = z.infer<typeof authSignOutOutput>;

/**
 * `changePassword` — for a signed-in player (it needs a valid access token
 * AND the current password). The new password follows the sign-up rule.
 *
 * It answers with a NEW session (`authSessionOutput`): every session the
 * account had, the caller's included, is ended, and the caller is signed in
 * afresh — so a client replaces its tokens exactly as it does after sign-in,
 * and every other device has to sign in with the new password.
 */
export const authChangePasswordInput = z.object({
  currentPassword: passwordField,
  newPassword: passwordField,
  refreshTransport: refreshTransportField,
});
export type AuthChangePasswordInput = z.infer<typeof authChangePasswordInput>;

/**
 * `redeemResetCode` — the way back in without email: the sysop issues a
 * one-time code in the console and gives it to the player, who sends it here
 * with their login name and a new password. Codes are 16 letters and digits,
 * shown as `XXXX-XXXX-XXXX-XXXX`; case, spaces and dashes do not matter.
 *
 * It does NOT sign the player in: on success every session of the account is
 * ended and the client calls `auth.signIn` with the new password.
 */
export const authRedeemResetCodeInput = z.object({
  loginName: loginNameField,
  // Loose on purpose (a payload cap): the exact shape is checked by the
  // server, which gives one answer for every code that does not work.
  code: z.string().min(1).max(64),
  newPassword: passwordField,
});
export type AuthRedeemResetCodeInput = z.infer<typeof authRedeemResetCodeInput>;

export const authRedeemResetCodeOutput = z.object({ passwordChanged: z.literal(true) });
export type AuthRedeemResetCodeOutput = z.infer<typeof authRedeemResetCodeOutput>;

/**
 * Built-in accounts, as the `auth.*` router sees them on one request: mint an
 * access token, and read or write the refresh cookie. The game service puts
 * this on the context ONLY when `AUTH_MODE=local`; its absence is what makes
 * every `auth.*` procedure except `methods` answer PRECONDITION_FAILED.
 * Types only — the implementation (keys, cookies) lives in apps/game.
 */
export interface LocalAuthContext {
  /** Sign a short-lived access token for this built-in account. */
  issueAccessToken(uid: string): { token: string; expiresAt: Date };
  /** The refresh token this request carried in its cookie, or null. */
  readRefreshCookie(): string | null;
  /** Hand the browser a refresh token as an HttpOnly cookie. */
  setRefreshCookie(token: string, expiresAt: Date): void;
  /** Tell the browser to drop the refresh cookie. */
  clearRefreshCookie(): void;
}
