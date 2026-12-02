/**
 * AUTH MODES — how this server knows who is asking.
 *
 * `AUTH_MODE` picks one of two sign-in systems for the whole process:
 *
 *   firebase  (the default — `AUTH_MODE` unset, empty or "firebase")
 *       The hosted game. Players sign in with Firebase; every request carries
 *       a Firebase ID token and an App Check token. Code: auth/firebase.ts.
 *       Needs FIREBASE_PROJECT_ID (boot fails without it).
 *
 *   local     (`AUTH_MODE=local`)
 *       A self-hosted BBS with no Google account. Login name + password; the
 *       game signs its own tokens. Code: auth/local.ts and the `auth.*`
 *       router. Needs AUTH_SIGNING_KEY_FILE (boot fails without it). No App
 *       Check, and nothing ever contacts Google.
 *
 * Any other value stops the boot. The mode is fixed for the life of a BBS —
 * the two systems issue different user ids.
 *
 * THIS FILE IS ONLY THE SELECTOR. Both systems implement one interface
 * (auth/verifier.ts) and exactly ONE of them is loaded, with a dynamic
 * `import()`:
 *   - firebase mode never loads auth/local.ts — the local verifier, its
 *     signing key and the code that mints tokens are not in the hosted game's
 *     process. (The `auth.*` router is registered in both modes; without the
 *     verifier it has nothing to work with and refuses everything except
 *     `auth.methods`.)
 *   - local mode never loads firebase-admin, so a self-hosted BBS does not
 *     initialise it or reach for Google credentials.
 * Both are held as invariants by tests: `__tests__/auth-mode.test.ts` (the
 * first) and `__tests__/auth-local.integration.test.ts` (the second).
 *
 * The choice is made while this module loads (top-level await), exactly when
 * the Firebase app used to be initialised here — so a missing
 * FIREBASE_PROJECT_ID still stops the boot at the same moment, and everything
 * exported below is ready by the time anyone can call it.
 */
import type { FastifyRequest } from "fastify";
import type { LocalAuthContext, RequestContext } from "@bbs/contracts";
import type { Db } from "@bbs/db";
import { resolveAuthMode, type AuthLogger, type AuthVerifier, type HeaderBag, type LocalAuthIo, type RequestMeta } from "./auth/verifier.js";

export type { AuthLogger, RequestMeta } from "./auth/verifier.js";

/** Which sign-in system this process runs — decided once, here. */
export const authMode = resolveAuthMode(process.env);

const verifier: AuthVerifier =
  authMode === "local"
    ? (await import("./auth/local.js")).createLocalVerifier(process.env)
    : (await import("./auth/firebase.js")).firebaseVerifier;

/**
 * Verify auth material from a header bag. HTTP requests pass their headers
 * straight through; WS subscriptions (S2 leg 4) synthesize the bag from
 * tRPC connectionParams before calling (browsers can't set WS headers).
 */
export function createContextFromHeaders(
  headers: HeaderBag,
  log: AuthLogger,
  meta: RequestMeta = {}
): Promise<Pick<RequestContext, "auth" | "client">> {
  return verifier.verify(headers, log, meta);
}

export async function createContextFromRequest(req: FastifyRequest): Promise<Pick<RequestContext, "auth">> {
  // `/trpc/:path` — the batch list. Falls back to the raw url for non-tRPC callers.
  const path = req.url.startsWith("/trpc/") ? req.url.slice("/trpc/".length).split("?")[0] ?? null : null;
  return createContextFromHeaders(req.headers, req.log, { path, transport: "http" });
}

/**
 * The once-per-boot line that says how this process authenticates. In
 * firebase mode that is the App Check banner it has always been
 * (`app check: ENFORCING` / `app check: soft (observe only)`) — hence the
 * name, which the boot code and the runbooks already use. In local mode it is
 * `auth mode: local (built-in accounts)`.
 */
export function logAppCheckMode(log: Pick<AuthLogger, "info" | "warn">): void {
  verifier.logMode(log);
}

/**
 * Delete the sign-in for `uid` (account deletion) in whichever system is
 * active: the Firebase Auth user, or the built-in account and its sessions.
 * Rejects with `code: "auth/user-not-found"` when there is none.
 */
export function deleteAuthUser(uid: string, db: Db): Promise<void> {
  return verifier.deleteUser(uid, db);
}

/**
 * Built-in accounts on one request (the `auth.*` router's tools), or
 * `undefined` in firebase mode — where the context simply does not carry it.
 */
export function localAuthFor(io: LocalAuthIo): LocalAuthContext | undefined {
  return verifier.localAuthFor?.(io);
}
