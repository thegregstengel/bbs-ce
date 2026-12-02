/**
 * What a self-hosted server does at boot that the hosted game does not
 * (SELF_HOSTED=1; plan §6.1). index.ts calls these two functions only when
 * the flag is set, so on the hosted game this module is never even loaded.
 *
 * BEFORE THE SERVER LISTENS — `prepareSelfHostedServer`:
 *   1. the unattended sysop account, if asked for (unattended.ts);
 *   2. the unattended BBS name, if asked for;
 *   3. if the server is STILL unclaimed: a fresh one-time setup code, stored
 *      as a hash and printed ONCE:
 *
 *        BBS SETUP — open http://<this host>/admin/setup and enter code  XXXX-XXXX-XXXX-XXXX
 *
 *      Every boot of an unclaimed server makes a new code; the previous one
 *      stops working. On a claimed server no code exists and none is made.
 *
 * AFTER IT LISTENS — `finishSelfHostedBoot`:
 *   4. the unattended first season, if asked for. Generating a galaxy takes
 *      seconds to minutes; the server answers `/health` and `/ready` (and
 *      `setup.status` says there is no season yet) meanwhile.
 *
 * NOTHING HERE STOPS THE BOOT. A database that cannot be reached, a bad
 * variable, a file that is missing: each is logged and the server starts
 * anyway. A server that will not start cannot be fixed from its console.
 */
import type { AuthMode } from "@bbs/contracts";
import type { Db } from "@bbs/db";
import { SETUP_CODE_LOG_EVENT, setupCodeLogLine } from "../auth/setupCode.js";
import { issueSetupCode } from "../repos/setup.js";
import { applyUnattendedFirstSeason, applyUnattendedOwner, applyUnattendedSiteName, type BootLog } from "./unattended.js";

export async function prepareSelfHostedServer(
  db: Db,
  env: NodeJS.ProcessEnv,
  log: BootLog,
  opts: { authMode: AuthMode }
): Promise<void> {
  await applyUnattendedOwner(db, env, log, opts);
  await applyUnattendedSiteName(db, env, log);
  try {
    const code = await issueSetupCode(db, { issuedBy: "boot", now: new Date() });
    if (code) {
      // THE one place the code is ever written anywhere. `event` and
      // `setupCode` are there for whatever wraps this log; the message is
      // what a sysop reads.
      log.info({ event: SETUP_CODE_LOG_EVENT, setupCode: code }, setupCodeLogLine(code));
    } else {
      log.info({ event: "setup.claimed" }, "this BBS has an owner; no setup code was made");
    }
  } catch (err) {
    log.error(
      { err },
      "could not make a setup code; this server cannot be claimed until it is restarted or `bbs setup-code` is run on it"
    );
  }
}

export async function finishSelfHostedBoot(db: Db, env: NodeJS.ProcessEnv, log: BootLog): Promise<void> {
  await applyUnattendedFirstSeason(db, env, log);
}
