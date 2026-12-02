/**
 * The auth facade — what the app knows about "who is signed in" and "give me
 * a token", with the account system behind it (self-contained container plan
 * §5.2).
 *
 * Why it exists: the hosted game and the Android app use Firebase accounts; a
 * self-hosted BBS will use accounts the game server keeps itself (login name
 * + password, plan §4.2), and in that mode no Firebase code may run at all.
 * Screens, contexts and the API transport talk to this interface so that the
 * account system is one decision made in one place (`services/auth/index`),
 * not an import of `firebase/auth` in every file that needs a user.
 *
 * There are two implementations. Firebase (`firebaseAuth.ts`) makes exactly
 * the SDK calls the call sites used to make themselves; errors from the SDK
 * are passed through untouched — the screens branch on `error.code`
 * (`auth/too-many-requests`, …) and still can. Built-in accounts
 * (`localAuth.ts`, web only) talk to the game server's `auth.*` router.
 *
 * Nothing in here imports Firebase, React or React Native.
 */

/** Which account system is behind the facade. */
export type AuthFacadeMode = "firebase" | "local";

/**
 * The signed-in account.
 *
 * Read fields from the object each time rather than copying them: an
 * implementation may keep them current in place. The Firebase one does —
 * after `updateDisplayName` or `reloadUser`, the same `AuthUser` the app
 * already holds reports the new values, as a Firebase `User` always did.
 */
export interface AuthUser {
  /** Stable account id — the `uid` the server keys the player on. */
  readonly uid: string;
  readonly email: string | null;
  /** The account's label. In Firebase mode the captain name chosen at sign-up rides here. */
  readonly displayName: string | null;
  readonly emailVerified: boolean;
  /**
   * How the account can sign in: `"password"`, `"google.com"` (Firebase's
   * provider ids), or `"local"` for a server-kept account.
   */
  readonly providerIds: readonly string[];
  /**
   * The name a built-in account signs in with (`"local"` accounts only). It is
   * fixed for the life of the account and is NOT the captain name. Absent on
   * Firebase accounts, which sign in with their email.
   */
  readonly loginName?: string;
}

/**
 * What the active mode can do. A screen offers a control only when its
 * capability is true; calling an unsupported operation rejects.
 */
export interface AuthCapabilities {
  /** `signInWithGoogle()` works through the facade. See the note in index.ts for native. */
  googleSignIn: boolean;
  /** `signInWithPassword()`. */
  passwordSignIn: boolean;
  /** `signUpWithPassword()`. */
  passwordSignUp: boolean;
  /** What the "identifier" of a password account is: an email address or a login name. */
  identifierKind: "email" | "loginName";
  /** Accounts must confirm an email address: `sendEmailVerification()` / `reloadUser()`. */
  emailVerification: boolean;
  /** `sendPasswordResetEmail()`. */
  passwordResetEmail: boolean;
  /** `updateDisplayName()`. */
  updateDisplayName: boolean;
  /**
   * `changePassword()`: the signed-in account can change its own password
   * with its current one. Absent (= no) outside built-in accounts — a
   * Firebase account changes its password through the reset email.
   */
  changePassword?: boolean;
  /**
   * `redeemResetCode()`: a forgotten password is replaced with a one-time
   * code the sysop issues. Absent (= no) outside built-in accounts.
   */
  resetCode?: boolean;
}

export type AuthListener = (user: AuthUser | null) => void;

export interface PasswordSignUp {
  /** Email address or login name, per `capabilities.identifierKind`. */
  identifier: string;
  password: string;
  /** The captain name chosen on the sign-up form, when the mode stores one on the account. */
  displayName?: string;
  /**
   * The sysop's invite code, on a BBS whose sign-up asks for one (built-in
   * accounts; `auth.methods` says when). Ignored by every other mode.
   */
  inviteCode?: string;
}

export interface PasswordChange {
  currentPassword: string;
  newPassword: string;
}

export interface ResetCodeRedemption {
  /** The login name of the account the code was issued for. */
  identifier: string;
  /** The code as the player typed it — the server forgives case, spaces and dashes. */
  code: string;
  newPassword: string;
}

export interface AuthFacade {
  readonly mode: AuthFacadeMode;
  readonly capabilities: AuthCapabilities;

  /**
   * The signed-in account right now, or null. Synchronous, so it is null
   * until the account system has started and restored a session — use
   * `onChange` to learn when that has happened.
   */
  readonly currentUser: AuthUser | null;

  /**
   * Subscribe to sign-in / sign-out. The listener is called once with the
   * restored session (or null) when the account system is ready, then on
   * every change. Returns the unsubscribe function.
   */
  onChange(listener: AuthListener): () => void;

  /**
   * A token the API accepts for the signed-in account, or null when nobody is
   * signed in. Implementations refresh an expiring token themselves;
   * `forceRefresh` asks for a new one regardless (after email verification,
   * so the server sees the new claim).
   */
  getIdToken(forceRefresh?: boolean): Promise<string | null>;

  /**
   * The App Check attestation token to send beside the ID token, or null when
   * the mode has none (always null outside Firebase). The first call may wait
   * for the first mint — see config/appCheckGate.ts.
   */
  getAppCheckToken(): Promise<string | null>;

  signOut(): Promise<void>;

  /** Sign in with Google. Rejects with the provider's error (e.g. `auth/popup-closed-by-user`). */
  signInWithGoogle(): Promise<void>;

  /** Sign in with an identifier (email or login name) and password. */
  signInWithPassword(identifier: string, password: string): Promise<void>;

  /**
   * Create an account and sign it in. In Firebase mode this also stores
   * `displayName` on the account and sends the verification email — the three
   * steps the sign-up screen has always made, in that order.
   */
  signUpWithPassword(input: PasswordSignUp): Promise<void>;

  /** (Re)send the verification email to the signed-in account. */
  sendEmailVerification(): Promise<void>;

  /**
   * Re-read the signed-in account from the account system (has the email
   * been verified yet?). Resolves to the refreshed user, or null when nobody
   * is signed in.
   */
  reloadUser(): Promise<AuthUser | null>;

  /** Send a password reset email to `email`. */
  sendPasswordResetEmail(email: string): Promise<void>;

  /** Change the signed-in account's display name. */
  updateDisplayName(displayName: string): Promise<void>;

  /**
   * Change the signed-in account's password (`capabilities.changePassword`).
   * Every other session of the account is ended; this one carries on, with
   * new tokens. Present only in a mode that supports it.
   */
  changePassword?(input: PasswordChange): Promise<void>;

  /**
   * Set a new password with a one-time reset code (`capabilities.resetCode`).
   * It does NOT sign in: every session of the account is ended, and the
   * player signs in with the new password next. Present only in a mode that
   * supports it.
   */
  redeemResetCode?(input: ResetCodeRedemption): Promise<void>;
}
