/**
 * A facade that exists at once while its implementation is still loading.
 *
 * The Firebase implementation may arrive through a dynamic `import()` (the
 * self-hosted build, so that local mode never fetches it). The page needs a
 * facade to hand to the API transport and the shell before that resolves, so
 * every call here waits for the load and then passes straight through.
 *
 * The load is started when this is created — the same moment Firebase used
 * to initialise (module load), so Auth restores its session and App Check
 * starts its first mint at page load, not on first use.
 *
 * If the load fails (a chunk that will not download), listeners are told
 * "nobody is signed in" so the sign-in wall renders, and each call rejects
 * with the load's error — the wall shows it when the button is pressed.
 */
import type { ConsoleAuth } from "./types.js";

export function createLazyConsoleAuth(mode: ConsoleAuth["mode"], load: () => Promise<ConsoleAuth>): ConsoleAuth {
  let inner: ConsoleAuth | null = null;
  const loaded: Promise<ConsoleAuth> = Promise.resolve()
    .then(load)
    .then((auth) => {
      inner = auth;
      return auth;
    });
  loaded.catch((error: unknown) => console.error("[auth] the account system failed to load", error));

  return {
    mode,

    get currentUser() {
      return inner?.currentUser ?? null;
    },

    onChange(listener) {
      let cancelled = false;
      let unsubscribe: (() => void) | null = null;
      loaded.then(
        (auth) => {
          if (!cancelled) unsubscribe = auth.onChange(listener);
        },
        () => {
          if (!cancelled) listener(null);
        },
      );
      return () => {
        cancelled = true;
        unsubscribe?.();
      };
    },

    getIdToken: async (forceRefresh) => (await loaded).getIdToken(forceRefresh),
    getAppCheckToken: async () => (await loaded).getAppCheckToken(),
    signOut: async () => (await loaded).signOut(),
    signInWithGoogle: async () => (await loaded).signInWithGoogle(),
    signInWithPassword: async (identifier, password) => (await loaded).signInWithPassword(identifier, password),
  };
}
