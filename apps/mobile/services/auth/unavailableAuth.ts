/**
 * A facade for a mode this build cannot serve: nobody is signed in, nothing
 * can sign in, and no account system's code is loaded or run. The app shows
 * its signed-out state instead of crashing.
 *
 * It stood in for built-in accounts (`authMode: "local"`) until that
 * implementation landed (localAuth.ts). No mode uses it today; it stays as
 * the safe answer for the next mode that is announced before it is built.
 */
import type { AuthFacade, AuthFacadeMode } from "./types";

export function createUnavailableAuth(mode: AuthFacadeMode, reason: string): AuthFacade {
  const unavailable = (): Promise<never> => Promise.reject(new Error(reason));
  return {
    mode,
    capabilities: {
      googleSignIn: false,
      passwordSignIn: false,
      passwordSignUp: false,
      identifierKind: mode === "local" ? "loginName" : "email",
      emailVerification: false,
      passwordResetEmail: false,
      updateDisplayName: false,
    },
    currentUser: null,
    onChange(listener) {
      // Asynchronously, like every real account system: "ready, signed out".
      let cancelled = false;
      Promise.resolve().then(() => {
        if (!cancelled) listener(null);
      });
      return () => {
        cancelled = true;
      };
    },
    getIdToken: () => Promise.resolve(null),
    getAppCheckToken: () => Promise.resolve(null),
    signOut: () => Promise.resolve(),
    signInWithGoogle: unavailable,
    signInWithPassword: unavailable,
    signUpWithPassword: unavailable,
    sendEmailVerification: unavailable,
    reloadUser: () => Promise.resolve(null),
    sendPasswordResetEmail: unavailable,
    updateDisplayName: unavailable,
  };
}
