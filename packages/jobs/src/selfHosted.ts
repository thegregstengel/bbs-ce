/**
 * SELF_HOSTED — is this process part of a self-hosted BBS (the container
 * image), or of the hosted game?
 *
 * THIS IS THE ONE PLACE THE VARIABLE IS READ. The game, the worker and the
 * `bbs` command all ask here; a test walks the source and fails if
 * `SELF_HOSTED` is read anywhere else.
 *
 *   unset, "" or "0"   the hosted game (staging and prod set nothing): every
 *                      self-hosted behaviour is off and nothing changes.
 *   "1"                a self-hosted BBS. What it turns on, all in the game
 *                      unless noted:
 *                        - the first owner is made ONLY with the one-time
 *                          setup code (`setup.claim`), the unattended
 *                          variables, `ADMIN_BOOTSTRAP_UID` or the `bbs`
 *                          command; `admin.admins.bootstrapSelf` is refused;
 *                        - `setup.*` and `/bbs-config.js` exist;
 *                        - `site.info` answers from the `site` settings;
 *                        - CORS allows `CORS_ORIGINS` and nothing else;
 *                        - built-in accounts cannot sign up before the server
 *                          is claimed;
 *                        - the worker builds a deferred galaxy without the
 *                          three-minute wait.
 *   anything else      stops the boot. A mistyped value must never quietly
 *                      mean "hosted": that would leave a sysop's server with
 *                      the official CORS list and the open first-admin door.
 *
 * It combines with AUTH_MODE (apps/game/src/auth.ts) like this:
 *
 *   SELF_HOSTED=1, AUTH_MODE=local      the image's default — built-in accounts.
 *   SELF_HOSTED=1, AUTH_MODE=firebase   bring-your-own Firebase (plan §4.3).
 *   unset,         AUTH_MODE unset      the hosted game.
 *   unset,         AUTH_MODE=local      built-in accounts with none of the
 *                                       above — development and tests only.
 *                                       Never expose it: `bootstrapSelf` is
 *                                       open while the roster is empty.
 */
export function resolveSelfHosted(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SELF_HOSTED;
  if (raw === undefined || raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error(`SELF_HOSTED must be "1" or unset (got ${JSON.stringify(raw)}). Leave it unset for the hosted game.`);
}

/**
 * The same answer for this process. Read on each call (one property lookup),
 * so it needs no reset between tests; every entry point also calls it once at
 * boot, which is where a bad value stops the process.
 */
export function isSelfHosted(): boolean {
  return resolveSelfHosted(process.env);
}
