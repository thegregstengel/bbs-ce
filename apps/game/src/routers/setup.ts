/**
 * `setup.*` and `site.*` — a self-hosted BBS being claimed, and describing
 * itself (self-contained BBS plan §6.1, §6.2). The wire shapes are in
 * @bbs/contracts setup.ts; the database half is repos/setup.ts.
 *
 * ALL THREE PROCEDURES ARE PUBLIC — they have to work before anyone has an
 * account — so each one is written to be safe to hand to a stranger:
 *
 *   site.info      name, sysop contact, message of the day, sign-up policy.
 *                  Built field by field (@bbs/domain `publicSiteInfo`); the
 *                  invite code is not among the fields. On the hosted game it
 *                  answers fixed official values and reads nothing.
 *   setup.status   three yes/no facts and the auth mode.
 *   setup.claim    the one-time setup code → the first owner. See below.
 *
 * `setup.*` EXISTS ONLY ON A SELF-HOSTED SERVER. With SELF_HOSTED unset both
 * procedures answer NOT_FOUND from a middleware, before input parsing and
 * before any database read — the hosted game does no work for them.
 *
 * WHAT `setup.claim` DOES, in order:
 *   1. checks what is NOT secret — the login name, password and captain name
 *      against the same rules sign-up and `player.bootstrap` apply — and says
 *      what is wrong. No code is needed to be told "password too short".
 *   2. counts one try against the code and compares it, in constant time
 *      (repos/setup.ts `admitSetupCode`). Wrong code, no code, a used-up
 *      code and "this server already has an owner" are ONE answer.
 *   3. only now hashes the password — an unauthenticated caller without the
 *      code cannot make the server spend a hash.
 *   4. in one transaction, under the roster lock: the server is still
 *      unclaimed, the code is spent, and the account, its captain and the
 *      owner role are created (or, with bring-your-own Firebase, the
 *      signed-in caller becomes owner). Then signs the caller in exactly as
 *      `auth.signIn` does.
 *
 * The sign-up policy does not apply to the claim: it is how the first account
 * comes to exist, including on a server whose sign-up is closed.
 *
 * The code and the password are never logged: these are public procedures,
 * so the game_log middleware (playerProcedure) never sees their input, and
 * request logs carry no bodies. The audit row for a claim names the new
 * owner and the door used, nothing else.
 *
 * `setup.claim` is billed to the address-keyed `auth` rate bucket
 * (ratelimit.ts), with sign-in: ten tries a minute per client address.
 */
import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import {
  router,
  publicProcedure,
  normalizeLoginName,
  setupClaimInput,
  setupClaimOutput,
  setupStatusOutput,
  siteInfoOutput,
} from "@bbs/contracts";
import { OFFICIAL_SITE_INFO, publicSiteInfo, validateName } from "@bbs/domain";
import { getMetaSocialConfig, getSiteConfig, isSelfHosted } from "@bbs/jobs";
import { loginNameProblem, passwordProblem } from "../auth/accountRules.js";
import { HashGateBusyError, passwordHashGate } from "../auth/hashGate.js";
import { PASSWORD_SALT_BYTES, hashPassword } from "../auth/password.js";
import { SetupError, admitSetupCode, claimAsSignedInUser, claimWithNewAccount, readSetupState } from "../repos/setup.js";
import { signUpDoor } from "../repos/signUpPolicy.js";
import { deliver } from "./auth.js";

/** `setup.*` does not exist on the hosted game. Runs before input parsing and before any read. */
const selfHostedProcedure = publicProcedure.use(({ next }) => {
  if (!isSelfHosted()) throw new TRPCError({ code: "NOT_FOUND", message: "This server is not a self-hosted BBS." });
  return next();
});

/** ONE sentence for a wrong code, a used-up code, no code at all, and a server that already has an owner. */
const SETUP_CODE_INVALID_MESSAGE =
  "That setup code does not work. Use the code from the server log; after too many wrong tries it stops working — restart the server or run `bbs setup-code` for a new one.";

function toTrpcError(err: SetupError): TRPCError {
  switch (err.code) {
    case "CODE_INVALID":
      return new TRPCError({ code: "UNAUTHORIZED", message: SETUP_CODE_INVALID_MESSAGE });
    case "LOGIN_TAKEN":
      return new TRPCError({ code: "CONFLICT", message: "That login name is taken. Please choose another." });
    case "CAPTAIN_NAME_REQUIRED":
      return new TRPCError({ code: "BAD_REQUEST", message: "Choose a captain name." });
  }
}

/** Run a repo call, turning its typed failures into the wire's. */
async function wire<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof SetupError) throw toTrpcError(err);
    if (err instanceof HashGateBusyError) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "The server is busy signing people in. Try again in a moment." });
    }
    throw err;
  }
}

function badRequest(message: string): TRPCError {
  return new TRPCError({ code: "BAD_REQUEST", message });
}

export const siteRouter = router({
  info: publicProcedure.output(siteInfoOutput).query(async ({ ctx }) => {
    // The hosted game: a constant. Only a self-hosted server has settings to read.
    if (!isSelfHosted()) return OFFICIAL_SITE_INFO;
    const info = publicSiteInfo(await getSiteConfig(ctx.db));
    // `signUp` is the door as it stands, not only the setting: until the
    // server has an owner nobody can sign up, whatever the policy will be.
    // The same function `auth.methods` and `auth.signUp` ask, so the three
    // cannot disagree.
    //
    // With bring-your-own Firebase the game has no sign-up of its own to
    // close — Firebase creates the accounts, and who may is set in the
    // sysop's Firebase project — so the honest answer there is "open".
    if (!ctx.localAuth) return { ...info, signUp: "open" as const };
    const door = await signUpDoor(ctx.db);
    return { ...info, signUp: door.state === "open" ? ("open" as const) : door.state === "invite" ? ("code" as const) : ("closed" as const) };
  }),
});

export const setupRouter = router({
  status: selfHostedProcedure.output(setupStatusOutput).query(async ({ ctx }) => ({
    ...(await readSetupState(ctx.db)),
    // The same test the `auth.*` router uses: built-in accounts are on the context or they are not.
    authMode: ctx.localAuth ? ("local" as const) : ("firebase" as const),
  })),

  claim: selfHostedProcedure
    .input(setupClaimInput)
    .output(setupClaimOutput)
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      // No account exists yet, so there is no galaxy: the global denylist row.
      const { profanityDenylist } = await getMetaSocialConfig(ctx.db, "");
      const captain = input.captainName === undefined ? null : validateName(input.captainName, profanityDenylist);
      if (captain && !captain.ok) throw badRequest(captain.reason);

      // ── bring-your-own Firebase: the signed-in caller becomes the owner ──
      if (!ctx.localAuth) {
        const uid = ctx.auth.uid;
        if (!uid) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in first, then enter the setup code." });
        await wire(async () => {
          const codeHash = await admitSetupCode(ctx.db, input.code);
          await claimAsSignedInUser(ctx.db, { codeHash, uid, email: ctx.auth.email, captainName: captain?.handle ?? null, now });
        });
        return { userId: uid, role: "owner" as const, session: null };
      }

      // ── built-in accounts: a new account, its captain and the owner role ──
      const localAuth = ctx.localAuth;
      if (input.loginName === undefined || input.password === undefined || !captain) {
        throw badRequest("A login name, a password and a captain name are needed.");
      }
      const loginName = normalizeLoginName(input.loginName);
      const password = input.password;
      const problem = loginNameProblem(loginName, profanityDenylist) ?? passwordProblem(password);
      if (problem) throw badRequest(problem);

      const session = await wire(async () => {
        // The code BEFORE the hash: no code, no half second of CPU.
        const codeHash = await admitSetupCode(ctx.db, input.code);
        const passwordHash = await passwordHashGate.run(() => hashPassword(password, randomBytes(PASSWORD_SALT_BYTES)));
        return claimWithNewAccount(ctx.db, {
          codeHash,
          loginName,
          passwordHash,
          captainName: captain.handle,
          clientFamily: ctx.clientFamily ?? "other",
          now,
        });
      });
      return { userId: session.uid, role: "owner" as const, session: deliver(localAuth, session, input.refreshTransport) };
    }),
});
