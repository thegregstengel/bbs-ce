/**
 * Auth router — built-in accounts (self-contained BBS plan §4.2).
 *
 * `auth.methods` is public and answers in every mode: it tells a client how
 * this server signs players in. Everything else works ONLY when the server
 * runs with `AUTH_MODE=local`; on the hosted game (Firebase) those procedures
 * answer PRECONDITION_FAILED and touch nothing. The switch is not a flag read
 * here — it is whether the service put `localAuth` on the context at all
 * (see apps/game/src/auth.ts).
 *
 * What each procedure does:
 *   signUp   login name + password → a new account and a signed-in session.
 *            It does NOT create the `users` row; `player.bootstrap` does, when
 *            the player picks a captain name — the same as with Firebase.
 *   signIn   login name + password → a session.
 *   refresh  a refresh token → a new access token AND a new refresh token
 *            (the old one stops working).
 *   signOut  ends the session the presented refresh token opens (its live
 *            token — a session id alone, or an old token, ends nothing here).
 *   changePassword   for a signed-in player: current password + new one →
 *            every session of the account is ended and the caller gets a new
 *            one. The only procedure here that needs an access token.
 *   redeemResetCode  login name + a sysop-issued one-time code + a new
 *            password → the password is set and every session ended. It does
 *            not sign the player in.
 *
 * A session is two tokens: a 1-hour access token the client sends as
 * `Authorization: Bearer …`, and a 60-day refresh token. The refresh token
 * travels in an HttpOnly cookie by default (the bundled web client), or in
 * the request/response body when the caller asks for `refreshTransport:
 * "body"` (clients that are not browsers).
 *
 * RULES THIS FILE KEEPS:
 *   - "No such login", "wrong password" and "account locked after too many
 *     wrong passwords" are the same answer: same code, same message, same
 *     time taken (repos/localAccounts.ts). So are all the ways a reset code
 *     can fail.
 *   - Passwords and tokens are never logged. These are public procedures, so
 *     the game_log middleware (playerProcedure) never sees their input.
 *   - Queries and mutations here are HTTP-only like every other procedure
 *     (the WebSocket carries subscriptions only — contracts' base procedure).
 *
 * WHAT STANDS BETWEEN THESE PROCEDURES AND SOMEONE GUESSING:
 *   1. the address-keyed `auth` rate buckets, at the HTTP edge (ratelimit.ts)
 *      — signUp, signIn, changePassword and redeemResetCode share one counter
 *      per client address, refresh has its own;
 *   2. the hash gate (auth/hashGate.ts) — at most two password hashes run at
 *      once, whoever is asking;
 *   3. per-account lockout with back-off (auth/lockout.ts), and a cap on
 *      tries per reset code (auth/resetCode.ts).
 * `__tests__/auth-ratelimit.test.ts` fails if a new mutation is added here
 * without deciding whether (1) covers it.
 */
import { TRPCError } from "@trpc/server";
import {
  router,
  publicProcedure,
  authChangePasswordInput,
  authMethodsOutput,
  authRedeemResetCodeInput,
  authRedeemResetCodeOutput,
  authRefreshInput,
  authSessionOutput,
  authSignInInput,
  authSignOutInput,
  authSignOutOutput,
  authSignUpInput,
  normalizeLoginName,
  LOGIN_NAME_MAX_LENGTH,
  LOGIN_NAME_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  REFRESH_TOKEN_TRANSPORTS,
  type AuthSessionOutput,
  type LocalAuthContext,
  type RefreshTokenTransport,
} from "@bbs/contracts";
import { getMetaSocialConfig } from "@bbs/jobs";
import { loginNameScreenProblem, loginNameShapeProblem, passwordProblem } from "../auth/accountRules.js";
import { HashGateBusyError } from "../auth/hashGate.js";
import { notifyRevocation } from "../live.js";
import {
  LocalAuthError,
  changePassword,
  createAccountWithSession,
  redeemResetCode,
  revokeSession,
  rotateSession,
  signInWithPassword,
  type IssuedSession,
} from "../repos/localAccounts.js";
import { inviteCodeMatches, signUpDoor } from "../repos/signUpPolicy.js";

/** Built-in accounts are off unless the service put `localAuth` on the context. */
const localProcedure = publicProcedure.use(({ ctx, next }) => {
  if (!ctx.localAuth) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This server does not use built-in accounts. Sign in with the method auth.methods reports.",
    });
  }
  return next({ ctx: { ...ctx, localAuth: ctx.localAuth } });
});

/** ONE sentence for both "no such login" and "wrong password". */
const BAD_CREDENTIALS_MESSAGE = "Wrong login name or password.";
/** ONE sentence for every way a refresh can fail. */
const SESSION_ENDED_MESSAGE = "Your session has ended. Please sign in again.";
/**
 * `changePassword`: ONE sentence for a wrong current password and for an
 * account that is locked after too many wrong ones. FORBIDDEN, not
 * UNAUTHORIZED — the caller IS signed in, and a client that answers 401 by
 * refreshing its token must not do that here.
 */
const WRONG_CURRENT_PASSWORD_MESSAGE = "That is not your current password.";
/** ONE sentence for every way a reset code can fail — including "no such login". */
const RESET_CODE_INVALID_MESSAGE = "That reset code does not work for this login name. Ask the sysop for a new one.";
/**
 * The sign-up door on a self-hosted server (repos/signUpPolicy.ts). FORBIDDEN,
 * and each sentence says no more than `auth.methods` already reports: a
 * missing invite code and a wrong one are the same answer.
 */
const SIGN_UP_UNCLAIMED_MESSAGE = "This BBS is still being set up. Sign-up opens once the sysop has finished.";
const SIGN_UP_CLOSED_MESSAGE = "Sign-up is closed on this BBS. Ask the sysop for an account.";
const INVITE_CODE_MESSAGE = "That invite code is not right. Ask the sysop for the current one.";

/** The one password rule: its length (auth/accountRules.ts). */
function assertPasswordAllowed(password: string): void {
  const problem = passwordProblem(password);
  if (problem) throw new TRPCError({ code: "BAD_REQUEST", message: problem });
}

function toTrpcError(err: LocalAuthError): TRPCError {
  switch (err.code) {
    case "LOGIN_TAKEN":
      return new TRPCError({ code: "CONFLICT", message: "That login name is taken. Please choose another." });
    case "BAD_CREDENTIALS":
      return new TRPCError({ code: "UNAUTHORIZED", message: BAD_CREDENTIALS_MESSAGE });
    case "ACCOUNT_DISABLED":
      return new TRPCError({ code: "FORBIDDEN", message: "This account has been disabled." });
    case "SESSION_INVALID":
      return new TRPCError({ code: "UNAUTHORIZED", message: SESSION_ENDED_MESSAGE });
    case "RESET_CODE_INVALID":
      return new TRPCError({ code: "UNAUTHORIZED", message: RESET_CODE_INVALID_MESSAGE });
  }
}

/** Run a repo call, turning its typed failures into the wire's. */
async function wire<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof LocalAuthError) throw toTrpcError(err);
    // Too many password hashes already waiting (auth/hashGate.ts). Says how
    // busy the server is and nothing about any account.
    if (err instanceof HashGateBusyError) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "The server is busy signing people in. Try again in a moment." });
    }
    throw err;
  }
}

/**
 * Mint the access token and hand both tokens over by the chosen transport.
 * Exported for `setup.claim`, which signs the new owner in the same way.
 */
export function deliver(
  localAuth: LocalAuthContext,
  session: IssuedSession,
  transport: RefreshTokenTransport | undefined
): AuthSessionOutput {
  const access = localAuth.issueAccessToken(session.uid);
  const inBody = transport === "body";
  if (!inBody) localAuth.setRefreshCookie(session.refreshToken, session.refreshTokenExpiresAt);
  return {
    uid: session.uid,
    loginName: session.loginName,
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt.toISOString(),
    // With the cookie transport the token is in the Set-Cookie header and
    // deliberately NOT in the body, where page scripts could read it.
    refreshToken: inBody ? session.refreshToken : null,
    refreshTokenExpiresAt: session.refreshTokenExpiresAt.toISOString(),
  };
}

/** The refresh token a request presents: its input (body transport) or its cookie. */
function presentedRefreshToken(
  localAuth: LocalAuthContext,
  input: { refreshTransport?: RefreshTokenTransport | undefined; refreshToken?: string | undefined }
): string | null {
  return input.refreshTransport === "body" ? (input.refreshToken ?? null) : localAuth.readRefreshCookie();
}

export const authRouter = router({
  methods: publicProcedure.output(authMethodsOutput).query(async ({ ctx }) => {
    if (!ctx.localAuth) return { mode: "firebase" as const, local: null };
    // Open unless a self-hosted server's settings say otherwise (and then
    // only that server reads anything): repos/signUpPolicy.ts.
    const door = await signUpDoor(ctx.db);
    return {
      mode: "local" as const,
      local: {
        signUp: door.state !== "closed",
        loginName: { minLength: LOGIN_NAME_MIN_LENGTH, maxLength: LOGIN_NAME_MAX_LENGTH },
        password: { minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH },
        refreshTransports: [...REFRESH_TOKEN_TRANSPORTS],
        // Present only when it applies — see the contract.
        ...(door.state === "invite" ? { inviteCodeRequired: true as const } : {}),
      },
    };
  }),

  signUp: localProcedure
    .input(authSignUpInput)
    .output(authSessionOutput)
    .mutation(async ({ ctx, input }) => {
      // THE DOOR FIRST, before the login name is even looked at: someone
      // without the invite code must not be able to learn which names are
      // taken. Every refused try has already been counted by the address
      // rate bucket (ratelimit.ts), the same as a wrong password.
      const door = await signUpDoor(ctx.db);
      if (door.state === "closed") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: door.reason === "unclaimed" ? SIGN_UP_UNCLAIMED_MESSAGE : SIGN_UP_CLOSED_MESSAGE,
        });
      }
      if (door.state === "invite" && !inviteCodeMatches(door.inviteCode, input.inviteCode)) {
        throw new TRPCError({ code: "FORBIDDEN", message: INVITE_CODE_MESSAGE });
      }

      const loginName = normalizeLoginName(input.loginName);
      const shapeProblem = loginNameShapeProblem(loginName);
      if (shapeProblem) throw new TRPCError({ code: "BAD_REQUEST", message: shapeProblem });
      assertPasswordAllowed(input.password);
      // No account exists yet, so there is no galaxy: the global denylist row.
      const { profanityDenylist } = await getMetaSocialConfig(ctx.db, "");
      const screenProblem = loginNameScreenProblem(loginName, profanityDenylist);
      if (screenProblem) throw new TRPCError({ code: "BAD_REQUEST", message: screenProblem });

      const session = await wire(() =>
        createAccountWithSession(ctx.db, {
          loginName,
          password: input.password,
          clientFamily: ctx.clientFamily ?? "other",
          now: new Date(),
        })
      );
      return deliver(ctx.localAuth, session, input.refreshTransport);
    }),

  signIn: localProcedure
    .input(authSignInInput)
    .output(authSessionOutput)
    .mutation(async ({ ctx, input }) => {
      // No shape checks here on purpose: a login name or password that could
      // never have been accepted at sign-up takes the same path, the same
      // time and the same answer as any other wrong one.
      const session = await wire(() =>
        signInWithPassword(ctx.db, {
          loginName: normalizeLoginName(input.loginName),
          password: input.password,
          clientFamily: ctx.clientFamily ?? "other",
          now: new Date(),
        })
      );
      return deliver(ctx.localAuth, session, input.refreshTransport);
    }),

  refresh: localProcedure
    .input(authRefreshInput)
    .output(authSessionOutput)
    .mutation(async ({ ctx, input }) => {
      const usingCookie = input.refreshTransport !== "body";
      const refreshToken = presentedRefreshToken(ctx.localAuth, input);
      if (!refreshToken) throw new TRPCError({ code: "UNAUTHORIZED", message: SESSION_ENDED_MESSAGE });
      try {
        const session = await wire(() => rotateSession(ctx.db, { refreshToken, now: new Date() }));
        return deliver(ctx.localAuth, session, input.refreshTransport);
      } catch (err) {
        // A cookie that no longer opens a session is only clutter — drop it.
        if (usingCookie && err instanceof TRPCError && err.code === "UNAUTHORIZED") ctx.localAuth.clearRefreshCookie();
        throw err;
      }
    }),

  signOut: localProcedure
    .input(authSignOutInput)
    .output(authSignOutOutput)
    .mutation(async ({ ctx, input }) => {
      const refreshToken = presentedRefreshToken(ctx.localAuth, input);
      if (refreshToken) await revokeSession(ctx.db, { refreshToken, now: new Date() });
      if (input.refreshTransport !== "body") ctx.localAuth.clearRefreshCookie();
      // Always the same answer: signing out twice, or with nothing to sign
      // out of, is still "you are signed out".
      return { signedOut: true as const };
    }),

  changePassword: localProcedure
    .input(authChangePasswordInput)
    .output(authSessionOutput)
    .mutation(async ({ ctx, input }) => {
      // Needs a signed-in caller: the account is the access token's, never a
      // login name from the input. (Checked here rather than with
      // `authedProcedure` so that on the hosted game the answer is the same
      // PRECONDITION_FAILED as for the rest of this router.)
      const uid = ctx.auth.uid;
      if (!uid) throw new TRPCError({ code: "UNAUTHORIZED" });
      // The new password's rule depends on nothing secret, so it is checked
      // first and says what is wrong. The CURRENT password gets no shape
      // check: anything wrong with it is the one "wrong password" answer.
      assertPasswordAllowed(input.newPassword);
      const session = await wire(() =>
        changePassword(ctx.db, {
          uid,
          currentPassword: input.currentPassword,
          newPassword: input.newPassword,
          clientFamily: ctx.clientFamily ?? "other",
          now: new Date(),
        }).catch((err: unknown) => {
          if (err instanceof LocalAuthError && err.code === "BAD_CREDENTIALS") {
            throw new TRPCError({ code: "FORBIDDEN", message: WRONG_CURRENT_PASSWORD_MESSAGE });
          }
          throw err;
        })
      );
      // Close the account's open live streams (the channel a ban uses): a
      // stream is authenticated once, when it connects, so one opened with an
      // old token would otherwise stay open. The caller's own stream
      // reconnects by itself with the new token.
      await notifyRevocation(ctx.db, { uid });
      // A new session: the caller replaces its tokens as after a sign-in.
      return deliver(ctx.localAuth, session, input.refreshTransport);
    }),

  redeemResetCode: localProcedure
    .input(authRedeemResetCodeInput)
    .output(authRedeemResetCodeOutput)
    .mutation(async ({ ctx, input }) => {
      assertPasswordAllowed(input.newPassword);
      const uid = await wire(() =>
        redeemResetCode(ctx.db, {
          loginName: normalizeLoginName(input.loginName),
          code: input.code,
          newPassword: input.newPassword,
          now: new Date(),
        })
      );
      // As in changePassword: close live streams opened with the old tokens.
      await notifyRevocation(ctx.db, { uid });
      // Whatever cookie this browser held belongs to a session that no
      // longer exists.
      ctx.localAuth.clearRefreshCookie();
      return { passwordChanged: true as const };
    }),
});
