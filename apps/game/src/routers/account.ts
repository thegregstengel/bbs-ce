/**
 * Account router — self-service account deletion (Play Store compliance;
 * cutover Phase 6 prerequisite: bigbangsmugglers.com/delete-account points
 * players here once the legacy stack's admin-driven path is destroyed).
 *
 * Doctrine hooks: destructive op ⇒ name-typed confirmation; the mutation
 * writes audit_log (actor = the uid, no PII in details).
 *
 * What deletion removes: the Firebase Auth user (login) and every PII field
 * we hold — email, display name, notification prefs, FCM/push tokens,
 * last-seen/IP/geo rollups, session telemetry, device records, any admin
 * grant. What stays, anonymized: the users row itself (uid is an FK target),
 * lifetime_stats, per-season players rows (game history), streaks, awards,
 * game_log, feedback threads — standard anonymized-aggregate practice. Bans
 * stay keyed by uid on purpose (ban-evasion integrity).
 *
 * Failure order (deliberate): scrub pg FIRST, delete Auth LAST. An Auth
 * delete that succeeded before a pg failure would strand an account nobody
 * can log into to retry; the reverse — a repeated pg scrub — is harmless.
 * A retry after a failed Auth delete confirms with the literal "DELETE"
 * (the display name is already gone).
 *
 * Uses authedProcedure, not playerProcedure: banned accounts may still
 * delete themselves (the ban row survives by uid), and the game_log
 * middleware has no business recording a deletion's input.
 *
 * The MECHANICS live in repos/account.ts (`purgeAccount`) so the operator's
 * `admin.players.deleteAccount` — support's path for a player who can no
 * longer log in — runs the identical scrub. This router owns only the
 * self-serve confirmation ritual and the player-facing copy.
 */
import { TRPCError } from "@trpc/server";
import {
  router,
  authedProcedure,
  clientSafeInternalError,
  deleteAccountInput,
  deleteAccountOutput,
  DELETE_CONFIRM_LITERAL,
} from "@bbs/contracts";
import { AccountPurgeError, loadAccount, purgeAccount } from "../repos/account.js";

export const accountRouter = router({
  deleteAccount: authedProcedure
    .input(deleteAccountInput)
    .output(deleteAccountOutput)
    .mutation(async ({ ctx, input }) => {
      const uid = ctx.auth.uid;
      const { user, alreadyScrubbed } = await loadAccount(ctx.db, uid);

      // Name-typed confirmation: the CURRENT display name, or the literal
      // when the account has none. An earlier attempt whose Auth delete
      // failed already renamed the row to DELETED_ACCOUNT_NAME — that (a
      // re-fetched prompt) and the plain literal both pass on retry.
      const expected = user?.displayName ?? DELETE_CONFIRM_LITERAL;
      const confirmed =
        input.confirmText === expected || (alreadyScrubbed && input.confirmText === DELETE_CONFIRM_LITERAL);
      if (!confirmed) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            expected === DELETE_CONFIRM_LITERAL
              ? `Confirmation text does not match. Type ${DELETE_CONFIRM_LITERAL} exactly to delete this account.`
              : "Confirmation text does not match. Type your captain name exactly as shown to delete this account.",
        });
      }

      // Leave the season, scrub pg, delete the Auth login — one shared path.
      try {
        await purgeAccount(ctx.db, {
          uid,
          actorUserId: uid,
          action: "account.delete",
          ...(ctx.authAdmin ? { authAdmin: ctx.authAdmin } : {}),
        });
      } catch (err) {
        if (err instanceof AccountPurgeError) {
          // clientSafeInternalError: a 500 whose message is the player's next
          // step, so it opts out of the generic-message scrub (contracts).
          if (err.code === "AUTH_UNAVAILABLE") throw clientSafeInternalError({ message: err.message });
          if (err.code === "AUTH_FAILED") throw clientSafeInternalError({ message: err.message, cause: err.reason });
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
        }
        throw err;
      }

      return { deleted: true as const };
    }),
});
