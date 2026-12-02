/**
 * The console's auth facade — "who is signed in" and "give me a token", with
 * the account system behind it (self-contained container plan §5.3).
 *
 * It is the web client's facade, narrowed to what a console needs: there is
 * no sign-up, no email verification and no profile here. Using the SAME
 * interface (not a look-alike) is what lets the built-in-accounts
 * implementation be the web client's own `createLocalAuth`, unchanged.
 *
 * Two implementations:
 *   - Firebase (`firebaseSdk.ts`, behind `lazy.ts`): Google sign-in — the
 *     hosted console, and a self-hosted BBS that brought its own Firebase.
 *   - local (`local.ts`): login name + password, kept by the game server.
 */
import type { AuthFacade, AuthUser } from "@web-client/services/auth/types";

export type ConsoleAuth = Pick<
  AuthFacade,
  "mode" | "currentUser" | "onChange" | "getIdToken" | "getAppCheckToken" | "signOut" | "signInWithGoogle" | "signInWithPassword"
>;

export type ConsoleUser = AuthUser;

/** What the sidebar calls the signed-in account: the email (Firebase) or the login name (built-in). */
export function accountLabel(user: ConsoleUser): string {
  return user.loginName ?? user.email ?? user.uid;
}
