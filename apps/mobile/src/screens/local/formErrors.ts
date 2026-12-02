/**
 * What the built-in-accounts forms SAY when the server refuses them — the
 * mapping from an `auth.*` failure to a sentence and the field it belongs
 * under. Pure, so the words are tested without a screen.
 *
 * Three refusals every form meets (plan §10.2, from M4):
 *   - 429 from the rate limiter in front of the API (not a tRPC error, so
 *     `code` is null): ten password calls a minute per address. Wait a minute.
 *   - tRPC `TOO_MANY_REQUESTS`: "the server is busy signing people in". Wait
 *     a moment.
 *   - a locked account answers exactly like a wrong password, on purpose. The
 *     screen cannot say "locked"; after a few failures in a row it may HINT.
 */
import { LocalAuthError } from "../../../services/auth/localAuthApi";

// ---- being asked to slow down ---------------------------------------------

export const RATE_LIMITED_MESSAGE = "Too many attempts from this address. Wait a minute, then try again.";
/** How long a form keeps its button off after each kind of "slow down". */
export const RATE_LIMITED_COOLDOWN_MS = 60_000;
export const BUSY_COOLDOWN_MS = 5_000;

/** Is this the address limiter's 429 (as opposed to the server being busy)? */
function isEdgeRateLimit(error: LocalAuthError): boolean {
  return error.kind === "rateLimited" && error.code === null;
}

/** How long the form should refuse to submit again after `error`, in ms (0 = not at all). */
export function cooldownAfter(error: unknown): number {
  if (!(error instanceof LocalAuthError) || error.kind !== "rateLimited") return 0;
  return isEdgeRateLimit(error) ? RATE_LIMITED_COOLDOWN_MS : BUSY_COOLDOWN_MS;
}

/** The sentence for a "slow down" answer, or null when `error` is not one. */
function slowDownText(error: LocalAuthError): string | null {
  if (error.kind !== "rateLimited") return null;
  // The busy answer is the server's own sentence; the limiter's is ours.
  return isEdgeRateLimit(error) ? RATE_LIMITED_MESSAGE : error.message;
}

// ---- sign-in ----------------------------------------------------------------

/** Wrong sign-ins in a row, in this tab, before the hint appears. */
export const LOCKOUT_HINT_AFTER = 3;
export const LOCKOUT_HINT =
  "After several wrong attempts an account is locked for up to 15 minutes; a sysop can issue a reset code.";

/** Does this failure count as "a wrong attempt" for the hint? Only the server's wrong-credentials answer. */
export function isWrongCredentials(error: unknown): boolean {
  return error instanceof LocalAuthError && error.kind === "unauthorized";
}

export function shouldShowLockoutHint(wrongInARow: number): boolean {
  return wrongInARow >= LOCKOUT_HINT_AFTER;
}

export function signInErrorText(error: unknown): string {
  if (!(error instanceof LocalAuthError)) return "Sign in failed. Please try again.";
  // Wrong credentials, a disabled account, an unreachable server: the
  // message is already the right sentence (the server's, where it has one).
  return slowDownText(error) ?? error.message;
}

// ---- redeeming a reset code ---------------------------------------------------

/**
 * The server answers the same way for an unknown login name and for a wrong,
 * expired, used-up or already-used code. So does this: one honest sentence
 * that does not guess which.
 */
export const RESET_CODE_FAILED_MESSAGE =
  "That code didn't work. Check the login name and the code, or ask your sysop for a new one — codes expire after 24 hours and stop working after a few wrong tries.";

export type ResetCodeField = "newPassword" | null;

export function resetCodeError(error: unknown): { field: ResetCodeField; message: string } {
  if (!(error instanceof LocalAuthError)) return { field: null, message: "Could not change the password. Please try again." };
  if (error.kind === "unauthorized") return { field: null, message: RESET_CODE_FAILED_MESSAGE };
  // `BAD_REQUEST` is the new password's rule (its length), in the server's words.
  if (error.kind === "invalid") return { field: "newPassword", message: error.message };
  return { field: null, message: slowDownText(error) ?? error.message };
}

// ---- changing the password while signed in --------------------------------------

export type ChangePasswordField = "currentPassword" | "newPassword" | null;

export function changePasswordError(error: unknown): { field: ChangePasswordField; message: string } {
  if (!(error instanceof LocalAuthError)) return { field: null, message: "Could not change the password. Please try again." };
  // FORBIDDEN: "That is not your current password." — also what a locked
  // account answers, so nothing more can be said than the server says.
  if (error.kind === "forbidden") return { field: "currentPassword", message: error.message };
  if (error.kind === "invalid") return { field: "newPassword", message: error.message };
  // UNAUTHORIZED is about the session, never the password: it ended.
  if (error.kind === "unauthorized") return { field: null, message: "You have been signed out. Please sign in again." };
  return { field: null, message: slowDownText(error) ?? error.message };
}

/** The checks a change-password form makes before it asks. Null when it may submit. */
export function changePasswordProblem(currentPassword: string, newPassword: string): { field: ChangePasswordField; message: string } | null {
  if (currentPassword.length === 0) return { field: "currentPassword", message: "Enter your current password." };
  if (currentPassword === newPassword) return { field: "newPassword", message: "The new password is the same as the current one." };
  return null;
}
