/**
 * `admin.accounts.*` — the console's desk for built-in accounts (self-contained
 * BBS plan §4.2). Mounted into the admin router by one line at the bottom of
 * routers/admin.ts; kept in its own file because it is auth code, read
 * separately from the game's operations.
 *
 * ONLY ON A SELF-HOSTED SERVER. These work when the game runs with
 * `AUTH_MODE=local`. On the hosted game (Firebase) every one answers
 * PRECONDITION_FAILED and reads nothing from the account tables: there are no
 * built-in accounts there.
 *
 * WHO MAY DO WHAT — two rules, both enforced here:
 *
 *   1. THE TIER: admin and owner. Every procedure below, the list included,
 *      is on `operatorProcedure` (admin+), the tier that already bans players
 *      and deletes accounts. Moderators and viewers get FORBIDDEN.
 *        - `issueResetCode` is the power to take an account over (whoever
 *          holds the code sets the password), so it cannot sit with content
 *          moderation.
 *        - `setDisabled` is a ban by another name, and bans are admin+.
 *        - `revokeSessions` signs a player out everywhere; kept with the
 *          other two so the desk has one rule.
 *        - `list` shows login names. A login name is half of a sign-in, is
 *          not the captain name, and is shown nowhere else in the game or the
 *          console — so it is not handed to roles that cannot act on it.
 *
 *   2. THE LADDER (`adminMayManageAccount` in @bbs/contracts): an admin may
 *      act on players, viewers and moderators — never on another admin or an
 *      owner. Only an owner may act on anyone. Without this, an admin could
 *      issue a reset code for the owner's account and become the owner. The
 *      rule is checked again when a code is REDEEMED
 *      (repos/localAccounts.ts), so a code issued before a promotion, or by
 *      someone since removed from the roster, does not work.
 *
 *   Nobody may disable their own account — that is how a sysop locks
 *   themselves out of their own server.
 *
 * The role gate runs before the mode gate and before input parsing, so an
 * under-ranked caller gets FORBIDDEN in every mode
 * (admin-roles.integration.test.ts walks every admin mutation for exactly
 * that).
 *
 * EVERY MUTATION WRITES AN AUDIT ROW, and no audit row ever holds a secret:
 * the reset code is returned to the caller once and is not in the audit row,
 * in clear or hashed.
 */
import { TRPCError } from "@trpc/server";
import {
  adminAccountTargetInput,
  adminAccountsListInput,
  adminAccountsListOutput,
  adminIssueResetCodeOutput,
  adminMayManageAccount,
  adminRevokeAccountSessionsOutput,
  adminSetAccountDisabledInput,
  adminSetAccountDisabledOutput,
  router,
  type AdminRole,
} from "@bbs/contracts";
import type { Db } from "@bbs/db";
import { notifyRevocation } from "../live.js";
import { findAccountForConsole, issueResetCode, listAccounts, revokeAccountSessions, setAccountDisabled } from "../repos/localAccountAdmin.js";
// Types only — admin.ts imports this file, so nothing may be imported back at runtime.
import type { operatorProcedure as OperatorProcedure } from "./admin.js";

type Audit = (
  db: Db,
  input: { actorUserId: string; action: string; targetKind: string; targetId: string; before?: unknown; after?: unknown }
) => Promise<void>;

/** What an audit row calls a built-in account (`audit_log.target_kind`). */
const TARGET_KIND = "local_account";

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * The account a mutation names — after checking that this console user may
 * act on it (rule 2 in the file header).
 */
async function manageableAccount(db: Db, actorRole: AdminRole, uid: string) {
  const account = await findAccountForConsole(db, uid);
  if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "No built-in account with that uid" });
  if (!adminMayManageAccount(actorRole, account.consoleRole)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `That account belongs to a console ${account.consoleRole}. Your role (${actorRole}) can only manage accounts ranked below it — ask an owner.`,
    });
  }
  return account;
}

export function buildAdminAccountsRouter(deps: { operatorProcedure: typeof OperatorProcedure; audit: Audit }) {
  const { audit } = deps;

  /** admin+ first (rule 1), then "is this a self-hosted server at all?". */
  const accountsProcedure = deps.operatorProcedure.use(({ ctx, next }) => {
    if (!ctx.localAuth) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "This server does not use built-in accounts, so there are none to manage here.",
      });
    }
    return next();
  });

  return router({
    /** Find accounts by the start of a login name, or one by uid. Read-only. */
    list: accountsProcedure
      .input(adminAccountsListInput)
      .output(adminAccountsListOutput)
      .query(async ({ ctx, input }) => {
        const accounts = await listAccounts(ctx.db, {
          loginNamePrefix: input?.loginNamePrefix,
          uid: input?.uid,
          limit: input?.limit ?? 50,
          now: new Date(),
        });
        return accounts.map((a) => ({
          uid: a.uid,
          loginName: a.loginName,
          displayName: a.displayName,
          consoleRole: a.consoleRole,
          createdAt: a.createdAt.toISOString(),
          passwordChangedAt: a.passwordChangedAt.toISOString(),
          disabledAt: iso(a.disabledAt),
          lockedUntil: iso(a.lockedUntil),
          failedAttempts: a.failedAttempts,
          activeSessions: a.activeSessions,
          lastUsedAt: iso(a.lastUsedAt),
          resetCodeExpiresAt: iso(a.resetCodeExpiresAt),
        }));
      }),

    /**
     * Issue a one-time reset code. The code is in the response and nowhere
     * else: the database holds its hash, the audit row holds neither.
     */
    issueResetCode: accountsProcedure
      .input(adminAccountTargetInput)
      .output(adminIssueResetCodeOutput)
      .mutation(async ({ ctx, input }) => {
        const account = await manageableAccount(ctx.db, ctx.admin.role, input.uid);
        const issued = await issueResetCode(ctx.db, { uid: account.uid, issuedBy: ctx.auth.uid, now: new Date() });
        if (!issued) throw new TRPCError({ code: "NOT_FOUND", message: "No built-in account with that uid" });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "accounts.issueResetCode",
          targetKind: TARGET_KIND,
          targetId: account.uid,
          before: null,
          // The row id and the expiry identify the code for the record. NOT the code, NOT its hash.
          after: { resetCodeId: issued.codeId, expiresAt: issued.expiresAt.toISOString() },
        });
        return { uid: account.uid, loginName: account.loginName, code: issued.code, expiresAt: issued.expiresAt.toISOString() };
      }),

    /** Disable (and sign out everywhere) or enable an account. */
    setDisabled: accountsProcedure
      .input(adminSetAccountDisabledInput)
      .output(adminSetAccountDisabledOutput)
      .mutation(async ({ ctx, input }) => {
        if (input.disabled && input.uid === ctx.auth.uid) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot disable your own account." });
        }
        const account = await manageableAccount(ctx.db, ctx.admin.role, input.uid);
        const result = await setAccountDisabled(ctx.db, { uid: account.uid, disabled: input.disabled, now: new Date() });
        if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "No built-in account with that uid" });
        // Close the account's open live streams too (the same channel a ban uses).
        if (input.disabled) await notifyRevocation(ctx.db, { uid: account.uid });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: input.disabled ? "accounts.disable" : "accounts.enable",
          targetKind: TARGET_KIND,
          targetId: account.uid,
          before: { disabledAt: iso(result.before) },
          after: { disabledAt: iso(result.after), sessionsRevoked: result.sessionsRevoked },
        });
        return { uid: account.uid, disabledAt: iso(result.after), sessionsRevoked: result.sessionsRevoked };
      }),

    /** "Sign out everywhere" for one account. The password is untouched. */
    revokeSessions: accountsProcedure
      .input(adminAccountTargetInput)
      .output(adminRevokeAccountSessionsOutput)
      .mutation(async ({ ctx, input }) => {
        const account = await manageableAccount(ctx.db, ctx.admin.role, input.uid);
        const sessionsRevoked = await revokeAccountSessions(ctx.db, { uid: account.uid, now: new Date() });
        if (sessionsRevoked === null) throw new TRPCError({ code: "NOT_FOUND", message: "No built-in account with that uid" });
        await notifyRevocation(ctx.db, { uid: account.uid });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "accounts.revokeSessions",
          targetKind: TARGET_KIND,
          targetId: account.uid,
          before: null,
          after: { sessionsRevoked },
        });
        return { uid: account.uid, sessionsRevoked };
      }),
  });
}
