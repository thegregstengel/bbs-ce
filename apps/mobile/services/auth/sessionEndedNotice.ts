/**
 * "You have been signed out" — the one thing the sign-in screen needs to
 * know that the auth facade's `onChange(null)` does not say: WHY nobody is
 * signed in.
 *
 * There are three ways to end up on the sign-in screen of a self-hosted BBS:
 * the player has not signed in yet, the player signed out, or the SERVER
 * ended the session under an open page (password changed or reset somewhere
 * else, the account disabled or signed out from the console, the session
 * expired). Only the third deserves a sentence, and only the facade can tell
 * it from the others — it is the one moment a refresh is refused while a
 * session was in hand (localAuth.ts, `onSessionEnded`).
 *
 * This is where that moment is kept until the sign-in screen has shown it.
 * A sentence in memory, nothing else: no token, no account id, no storage.
 * Signing in (in this tab, or by following another tab) clears it.
 */

export const SESSION_ENDED_MESSAGE = "You have been signed out. Please sign in again.";

let notice: string | null = null;

/**
 * The server ended the session. `detail` is the server's own sentence when
 * it gave a reason worth repeating ("This account has been disabled.").
 */
export function noteSessionEnded(detail?: string | null): void {
  const extra = detail?.trim();
  notice = extra ? `${SESSION_ENDED_MESSAGE} ${extra}` : SESSION_ENDED_MESSAGE;
}

/** What the sign-in screen should say above its form, or null. */
export function sessionEndedNotice(): string | null {
  return notice;
}

export function clearSessionEndedNotice(): void {
  notice = null;
}
