/**
 * The built-in-accounts implementation of the auth facade (plan §4.2, §5.2):
 * login name + password, kept by the game server itself.
 *
 * A session is two things:
 *   - a REFRESH token, 60 days, rotated on every use. It lives in an HttpOnly
 *     cookie the server sets; this code never sees it and could not if it
 *     tried.
 *   - an ACCESS token, one hour. It is held in a variable in this module and
 *     NOWHERE else — not localStorage, not sessionStorage, not a cookie. A
 *     reload loses it, and gets a new one by spending the cookie.
 *
 * So the lifecycle is:
 *   page load   one `auth.refresh`. A session comes back (signed in) or the
 *               server says no (signed out). Only then do `onChange`
 *               listeners get their first call — exactly one, like Firebase.
 *   getIdToken  the token in hand; refreshed first when it is close to
 *               expiry, or when asked (`forceRefresh`). Every API request and
 *               every WebSocket connect asks here, so "refresh when someone
 *               next needs a token" covers a page that slept past the hour.
 *   sign-out    `auth.signOut`, then forget everything.
 *   password    `changePassword`: the server ends EVERY session of the
 *               account and answers with one new one. It is taken exactly as
 *               a sign-in's is, so this tab carries on; everything else that
 *               was signed in finds out on its next call (the API transport
 *               asks here for a new token when a call is refused —
 *               services/refusedCalls.ts — and a refused refresh is "signed
 *               out"). `redeemResetCode` sets a password and signs nobody in.
 *
 * THE ONE HARD RULE: a refresh token works once. Two refreshes with the same
 * cookie end the session (the server reads the second as theft). So refresh
 * is single-flight inside the page — concurrent `getIdToken` calls share one
 * promise — and every cookie-touching call runs under the cross-tab lock
 * (crossTab.ts).
 *
 * Failure has two meanings and they are kept apart:
 *   - the server REFUSED (`UNAUTHORIZED`, `FORBIDDEN`): the session is over.
 *     Signed out, listeners told, nothing retried.
 *   - the server could not be ASKED (offline, 5xx): nothing is known. The
 *     session is kept; a token that is still good is still returned; one that
 *     has expired makes `getIdToken` reject so the request fails as a network
 *     error instead of going out with no bearer. Attempts are spaced out.
 *
 * No Firebase here, by import or by call. A test walks this module's imports
 * to keep it so.
 */
import { LocalAuthError, type LocalAuthApi, type LocalSessionResult } from "./localAuthApi";
import type { CrossTab } from "./crossTab";
import type {
  AuthCapabilities,
  AuthFacade,
  AuthListener,
  AuthUser,
  PasswordChange,
  PasswordSignUp,
  ResetCodeRedemption,
} from "./types";

export const LOCAL_CAPABILITIES: AuthCapabilities = Object.freeze({
  googleSignIn: false,
  passwordSignIn: true,
  passwordSignUp: true,
  identifierKind: "loginName",
  emailVerification: false,
  passwordResetEmail: false,
  // The account has no display name of its own; the captain name lives on the
  // player's profile. `updateDisplayName` only tells the facade what that
  // name now is, so `currentUser.displayName` shows it. See below.
  updateDisplayName: true,
  changePassword: true,
  resetCode: true,
});

const LOCAL_PROVIDER_IDS: readonly string[] = Object.freeze(["local"]);

/** Refresh this long before expiry — or a quarter of the lifetime, if that is shorter. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** After a refresh that could not reach the server, wait this long before trying again. */
const RETRY_SPACING_MS = 5_000;

export interface LocalAuthOptions {
  api: LocalAuthApi;
  crossTab: CrossTab;
  now?: () => number;
  /** Where "could not restore / could not reach" is reported. Defaults to console.warn. */
  onWarning?: (message: string, error: unknown) => void;
  /**
   * Called when the SERVER ends a session this page was holding: a refresh
   * was refused while somebody was signed in (password changed or reset
   * elsewhere, the account disabled or signed out from the console, the
   * session expired). Not called for the player's own sign-out, for a
   * sign-out followed from another tab, or for a page load that simply found
   * no session. `error` is the refusal — its `message` is the server's
   * sentence. Runs before the listeners hear "signed out".
   */
  onSessionEnded?: (error: LocalAuthError) => void;
}

interface Session {
  uid: string;
  loginName: string;
  accessToken: string;
  /** On the local clock: when the token stops being accepted. */
  expiresAt: number;
  /** When to refresh rather than use it. */
  refreshAt: number;
}

interface Subscriber {
  listener: AuthListener;
  /** Has this listener had its first call yet? */
  called: boolean;
}

function unsupported(what: string): Promise<never> {
  return Promise.reject(new Error(`${what} is not available with built-in accounts.`));
}

export function createLocalAuth(options: LocalAuthOptions): AuthFacade {
  const { api, crossTab } = options;
  const now = options.now ?? Date.now;
  const warn = options.onWarning ?? ((message: string, error: unknown) => console.warn(`[auth] ${message}`, error));

  let session: Session | null = null;
  let user: AuthUser | null = null;
  /**
   * The captain name, once known. The account itself only has a login name;
   * the captain is created by `player.bootstrap` and read from `player.me`,
   * and whoever does that tells the facade through `updateDisplayName`.
   * Until then `displayName` is the login name.
   */
  let captainName: string | null = null;
  let ready = false;
  /**
   * Bumped whenever the signed-in account changes (in, out, or to another
   * account). A refresh that was waiting for the lock compares it afterwards:
   * if it moved, the session it meant to renew is not the current one.
   */
  let epoch = 0;

  const subscribers = new Set<Subscriber>();

  function emit(): void {
    for (const subscriber of [...subscribers]) {
      if (!subscribers.has(subscriber)) continue;
      subscriber.called = true;
      try {
        subscriber.listener(user);
      } catch (error) {
        console.error("[auth] a listener threw", error);
      }
    }
  }

  /** Take a server answer as the current session. Tells listeners only if the ACCOUNT changed. */
  function adopt(result: LocalSessionResult, label?: string): void {
    const { session: s, accessTokenTtlMs: ttl } = result;
    const receivedAt = now();
    const changed = session?.uid !== s.uid;
    session = {
      uid: s.uid,
      loginName: s.loginName,
      accessToken: s.accessToken,
      expiresAt: receivedAt + ttl,
      refreshAt: receivedAt + ttl - Math.min(REFRESH_MARGIN_MS, ttl / 4),
    };
    if (changed) {
      epoch += 1;
      captainName = label && label.trim().length > 0 ? label.trim() : null;
      const loginName = s.loginName;
      // One object per signed-in account, read through — the same "live
      // view" the Firebase implementation gives: after `updateDisplayName`,
      // the AuthUser the app already holds reports the new name.
      user = {
        uid: s.uid,
        email: null,
        get displayName() {
          return captainName ?? loginName;
        },
        emailVerified: false,
        providerIds: LOCAL_PROVIDER_IDS,
        loginName,
      };
      if (ready) emit();
    }
  }

  function clear(): void {
    if (!session) return;
    session = null;
    user = null;
    captainName = null;
    epoch += 1;
    if (ready) emit();
  }

  // ---- refresh: one at a time, here and across tabs ----

  let refreshing: Promise<void> | null = null;
  let lastUnreachableAt = Number.NEGATIVE_INFINITY;
  let lastUnreachableError: unknown = null;

  /**
   * Spend the cookie for a new access token. Resolves whether the result is
   * "signed in" or "signed out"; rejects only when the server could not be
   * asked. `renewing` says a session was in hand when this was requested.
   */
  function refresh(renewing: boolean): Promise<void> {
    if (!refreshing) {
      const startedAt = epoch;
      refreshing = crossTab
        .withLock(async () => {
          // We may have waited for another tab, or for a sign-out in this
          // one. If the account changed meanwhile, the session this call
          // meant to renew is gone — do not spend the cookie on its behalf.
          if (renewing && epoch !== startedAt) return;
          try {
            adopt(await api.refresh());
          } catch (error) {
            if (error instanceof LocalAuthError && (error.rejected || error.kind === "unavailable")) {
              // The server said no: expired, revoked, reused, disabled, or
              // not a built-in-accounts server at all. That is signed out.
              if (session && options.onSessionEnded) {
                try {
                  options.onSessionEnded(error);
                } catch (hookError) {
                  console.error("[auth] onSessionEnded threw", hookError);
                }
              }
              clear();
              return;
            }
            lastUnreachableAt = now();
            lastUnreachableError = error;
            throw error;
          }
        })
        .finally(() => {
          refreshing = null;
        });
    }
    return refreshing;
  }

  // ---- page load: restore from the cookie, then announce the first state ----

  const restored: Promise<void> = refresh(false)
    .catch((error: unknown) => {
      // Could not ask. Start signed out; the cookie is untouched, so a reload
      // (or signing in) picks the session up again.
      warn("could not check for an existing session", error);
    })
    .then(() => {
      ready = true;
      emit();
    });

  // ---- other tabs ----

  crossTab.subscribe((event) => {
    if (!ready) return; // our own restore is about to read the same cookie
    if (event.type === "signed-out") {
      // The cookie is gone. No call: just follow.
      clear();
      return;
    }
    // Someone signed in elsewhere. If that is not who this tab has, take the
    // cookie's session (one refresh, under the lock, for our own token).
    if (!session || session.uid !== event.uid) {
      refresh(false).catch((error: unknown) => warn("could not follow a sign-in from another tab", error));
    }
  });

  async function signedIn(work: () => Promise<LocalSessionResult>, label?: string): Promise<void> {
    await restored;
    await crossTab.withLock(async () => {
      const result = await work();
      adopt(result, label);
      // Announced BEFORE the lock is released, so a tab queued behind this
      // call has (in practice) heard the news by the time its turn comes.
      crossTab.announce("signed-in", result.session.uid);
    });
  }

  return {
    mode: "local",
    capabilities: LOCAL_CAPABILITIES,

    get currentUser(): AuthUser | null {
      return user;
    },

    onChange(listener: AuthListener): () => void {
      const subscriber: Subscriber = { listener, called: false };
      subscribers.add(subscriber);
      if (ready) {
        // Asynchronously, like every account system — and only if a real
        // change has not already called it in the meantime.
        Promise.resolve().then(() => {
          if (!subscribers.has(subscriber) || subscriber.called) return;
          subscriber.called = true;
          listener(user);
        });
      }
      return () => {
        subscribers.delete(subscriber);
      };
    },

    async getIdToken(forceRefresh?: boolean): Promise<string | null> {
      await restored;
      if (!session) return null;

      const due = forceRefresh === true || now() >= session.refreshAt;
      if (due) {
        const stillGood = now() < session.expiresAt;
        // After a failed attempt, do not hammer a server that is down: every
        // request asks for a token, and each would otherwise retry.
        if (!forceRefresh && !refreshing && now() - lastUnreachableAt < RETRY_SPACING_MS) {
          if (stillGood) return session.accessToken;
          throw lastUnreachableError;
        }
        try {
          await refresh(true);
        } catch (error) {
          // Could not ask. A token that has not expired is still a token.
          if (!forceRefresh && session && now() < session.expiresAt) return session.accessToken;
          throw error;
        }
      }
      // `session` may have been cleared by the refresh (the server said no).
      return (session as Session | null)?.accessToken ?? null;
    },

    getAppCheckToken: () => Promise.resolve(null),

    async signOut(): Promise<void> {
      await restored;
      // The server call comes first and must succeed: it is what revokes the
      // session and drops the cookie. Forgetting the token while the cookie
      // lives on would look signed out and be signed in again on reload.
      await crossTab.withLock(async () => {
        await api.signOut();
        clear();
        // Before the lock is released: a tab waiting to refresh then sees
        // the sign-out when its turn comes and does not spend a call on a
        // cookie that is gone. (If the message loses that race the cost is
        // one refused refresh — the tab ends up signed out either way.)
        crossTab.announce("signed-out", null);
      });
    },

    signInWithGoogle: () => unsupported("Google sign-in"),

    signInWithPassword(identifier: string, password: string): Promise<void> {
      return signedIn(() => api.signIn({ loginName: identifier, password }));
    },

    signUpWithPassword(input: PasswordSignUp): Promise<void> {
      // `displayName` is the captain name chosen on the form. The account
      // does not store it (the captain is created by player.bootstrap); it is
      // kept as the label so the user reads right until then.
      return signedIn(
        () =>
          api.signUp({
            loginName: input.identifier,
            password: input.password,
            // Only when the form collected one (a BBS whose sign-up asks for it).
            ...(input.inviteCode !== undefined ? { inviteCode: input.inviteCode } : {}),
          }),
        input.displayName,
      );
    },

    sendEmailVerification: () => unsupported("Email verification"),

    reloadUser: async (): Promise<AuthUser | null> => {
      await restored;
      return user;
    },

    sendPasswordResetEmail: () => unsupported("A password reset email"),

    /**
     * Change the signed-in account's password. The server checks the current
     * one, ends every session the account has — this page's included — and
     * answers with ONE new session. That answer sets the refresh cookie, so
     * the call runs under the cross-tab lock like a sign-in, and its session
     * is adopted like a sign-in's: this tab stays signed in, with no
     * `onChange` (the account did not change).
     *
     * Other tabs of this browser share the new cookie: their old access token
     * is refused on its next use, they refresh once and carry on. Other
     * browsers and devices hold a dead refresh token: the same refresh is
     * refused and they are signed out.
     *
     * A wrong current password rejects with the server's `FORBIDDEN` sentence
     * and changes nothing (it also counts toward the account's lockout — the
     * form must not retry by itself).
     */
    async changePassword(input: PasswordChange): Promise<void> {
      await restored;
      const call = api.changePassword;
      if (!call) return unsupported("Changing the password");
      if (!session) throw new Error("changePassword: nobody is signed in");
      const startedAt = epoch;

      const attempt = async (accessToken: string): Promise<void> => {
        await crossTab.withLock(async () => {
          // Waited for another tab, or for a sign-out in this one: if the
          // account changed meanwhile, this is no longer its password to
          // change (and the cookie in the answer would be the wrong one).
          if (epoch !== startedAt || !session) {
            throw new LocalAuthError("unauthorized", "You have been signed out. Please sign in again.", "UNAUTHORIZED");
          }
          const result = await call(input, accessToken);
          adopt(result);
          // The cookie now opens a new session of the same account: tabs
          // that are signed in as it need nothing; a signed-out tab follows.
          crossTab.announce("signed-in", result.session.uid);
        });
      };

      // The token is fetched BEFORE the lock: a refresh takes the same lock.
      const token = await this.getIdToken();
      if (!token) throw new LocalAuthError("unauthorized", "You have been signed out. Please sign in again.", "UNAUTHORIZED");
      try {
        await attempt(token);
      } catch (error) {
        // `UNAUTHORIZED` here is about the ACCESS TOKEN (a wrong current
        // password is FORBIDDEN): it was cut after it was issued. One
        // refresh, one more try — and if the refresh is refused, the page is
        // signed out and the error says so.
        if (!(error instanceof LocalAuthError) || error.kind !== "unauthorized" || epoch !== startedAt) throw error;
        const renewed = await this.getIdToken(true);
        if (!renewed || renewed === token) throw error;
        await attempt(renewed);
      }
    },

    /**
     * Set a new password with the sysop's one-time code. Nobody is signed in
     * by it — the caller sends the player to the sign-in screen.
     *
     * The server ends every session of that account and drops THIS browser's
     * refresh cookie, whoever it belonged to. So it runs under the cookie
     * lock, and afterwards this page and its sibling tabs are signed out
     * (they would be at their next refresh anyway — better to say so now).
     */
    async redeemResetCode(input: ResetCodeRedemption): Promise<void> {
      await restored;
      const call = api.redeemResetCode;
      if (!call) return unsupported("A reset code");
      await crossTab.withLock(async () => {
        await call({ loginName: input.identifier, code: input.code, newPassword: input.newPassword });
        clear();
        crossTab.announce("signed-out", null);
      });
    },

    /**
     * Record the captain name. No server call: the name is written by
     * `player.bootstrap` / `player.updateProfile`, which the caller makes;
     * this keeps `currentUser.displayName` in step, in place, without an
     * `onChange` (Firebase's `updateProfile` does not fire one either).
     */
    async updateDisplayName(displayName: string): Promise<void> {
      if (!session) throw new Error("updateDisplayName: nobody is signed in");
      const trimmed = displayName.trim();
      captainName = trimmed.length > 0 ? trimmed : null;
    },
  };
}
