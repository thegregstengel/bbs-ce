/**
 * The auth seam: the one interface both sign-in systems implement, and the
 * rule that picks between them. See ../auth.ts for the overview.
 *
 * Deliberately tiny and free of imports with side effects — the selector, both
 * verifiers and the tests all load this file, so it must never pull in
 * firebase-admin or a signing key.
 */
import type { AuthMode, LocalAuthContext, RequestContext } from "@bbs/contracts";
import type { Db } from "@bbs/db";

export type HeaderBag = Record<string, string | string[] | undefined>;

/** Minimal logger shape — FastifyRequest.log satisfies it; WS upgrades pass their own. */
export interface AuthLogger {
  warn(obj: unknown, msg: string): void;
  info(obj: unknown, msg: string): void;
}

/** Per-request context the header bag alone can't carry (for observability only). */
export interface RequestMeta {
  /** The tRPC route param — a batch list like `player.me,nav.sector`. */
  path?: string | null;
  /** HTTP batch vs WS connect. WS logs once per connection, not per op. */
  transport?: "http" | "ws";
}

/** What a verifier needs from one HTTP exchange to read and write the refresh cookie. */
export interface LocalAuthIo {
  headers: HeaderBag;
  /** The HTTP reply. Absent on a WebSocket connection, where no cookie can be set. */
  reply?: { header(name: string, value: string): unknown } | undefined;
}

export interface AuthVerifier {
  readonly mode: AuthMode;
  /**
   * Turn a request's header bag into who is asking: `auth` (uid, email,
   * emailVerified, signInProvider, appCheckVerified) and the `client` build
   * label. A missing, expired or forged credential is an ANONYMOUS result
   * (`uid: null`), never a throw.
   */
  verify(headers: HeaderBag, log: AuthLogger, meta?: RequestMeta): Promise<Pick<RequestContext, "auth" | "client">>;
  /**
   * Remove the sign-in for `uid` (account deletion). Rejects with
   * `code: "auth/user-not-found"` when there is none — the account purge
   * (repos/account.ts) reads that code as "already deleted", which is what
   * makes a retried deletion succeed. `db` is the built-in account store;
   * the Firebase verifier has its own and ignores it.
   */
  deleteUser(uid: string, db: Db): Promise<void>;
  /** Say, once at boot, how this process authenticates. */
  logMode(log: Pick<AuthLogger, "info" | "warn">): void;
  /**
   * Built-in accounts only: what the `auth.*` router needs on one request.
   * The Firebase verifier does not have it, and that absence is what turns
   * `auth.signUp` / `signIn` / `refresh` / `signOut` off in firebase mode.
   */
  localAuthFor?(io: LocalAuthIo): LocalAuthContext;
}

/**
 * Which sign-in system this process uses.
 *
 * Unset (or empty) means `firebase`, so every environment that existed before
 * this setting — staging and prod — is unchanged without touching its config.
 * Any other value than the two names stops the boot: an auth setting that was
 * mistyped must never quietly become the other mode.
 */
export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const raw = env.AUTH_MODE;
  if (raw === undefined || raw === "" || raw === "firebase") return "firebase";
  if (raw === "local") return "local";
  throw new Error(`AUTH_MODE must be "firebase" or "local" (got ${JSON.stringify(raw)}). Leave it unset for Firebase.`);
}
