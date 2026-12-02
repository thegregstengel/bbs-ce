/**
 * UNATTENDED SETUP — the setup wizard's answers given as environment
 * variables, for a sysop who installs from a script (plan §6.1). Applied by
 * the game at boot, on a self-hosted server only (selfhost/boot.ts).
 *
 *   BBS_SYSOP_LOGIN            the sysop account's login name
 *   BBS_SYSOP_PASSWORD_FILE    a file holding its password (a Docker secret).
 *                              ONLY a file: an environment value is visible to
 *                              every process in the container and in
 *                              `docker inspect`. There is no BBS_SYSOP_PASSWORD.
 *   BBS_NAME                   the BBS's name (the `site` settings)
 *   BBS_FIRST_SEASON_NAME      create a first season with this name
 *   BBS_FIRST_SEASON_SIZE      small | medium | large, or a number of sectors
 *                              (default small)
 *   BBS_FIRST_SEASON_DAYS      its length in days (default: open-ended)
 *
 * THE RULES, each held by a test:
 *   - APPLIED ONCE, and never over a human's choice. The account only while
 *     the server has no owner; the name only while no `site` settings have
 *     ever been saved; the season only while there is no season at all. So
 *     the variables can stay set across restarts and do nothing more.
 *   - AN EXISTING ACCOUNT IS NEVER PROMOTED. If BBS_SYSOP_LOGIN names an
 *     account that already exists, nothing happens — the password in the file
 *     might not be that account's.
 *   - A BAD VALUE NEVER STOPS THE BOOT. Each step catches everything, logs
 *     one line saying what was wrong, and the server carries on (unclaimed,
 *     unnamed or without a season, as the case may be). A crash-loop would
 *     take the sysop's way of fixing it away.
 *   - NOTHING SECRET IS LOGGED: not the password, not the file's contents —
 *     the login name, the path and the reason only.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { FIRST_SEASON_PRESETS, normalizeLoginName, type AuthMode, type FirstSeasonPreset } from "@bbs/contracts";
import { auditLog, galaxies, gameConfig, seasons, type Db } from "@bbs/db";
import { DEFAULT_SITE_CONFIG, validateName, validateSiteConfig } from "@bbs/domain";
import { SITE_CONFIG_KEY, SITE_CONFIG_SCOPE, getMarketCatalog, getMetaSocialConfig, setGameConfig } from "@bbs/jobs";
import { loginNameProblem, passwordProblem } from "../auth/accountRules.js";
import { passwordHashGate } from "../auth/hashGate.js";
import { PASSWORD_SALT_BYTES, hashPassword } from "../auth/password.js";
import { createSeason } from "../repos/seasons.js";
import { SetupError, createOwnerUnattended, isClaimed } from "../repos/setup.js";

/** Who the unattended setup is, in `audit_log`, `game_config.updated_by` and `seasons.created_by`. */
export const UNATTENDED_ACTOR = "env-setup";
/** The captain the sysop account starts with; renamed in the game like any other. */
export const UNATTENDED_CAPTAIN_NAME = "Sysop";

export interface BootLog {
  info(obj: unknown, msg: string): void;
  warn(obj: unknown, msg: string): void;
  error(obj: unknown, msg: string): void;
}

/** A step's outcome — returned for tests; the log line is what a sysop reads. */
export type UnattendedOutcome = "applied" | "skipped" | "not-requested";

/** The file's text, minus the one line break an editor or `echo` leaves at the end. */
function readSecretFile(path: string): string {
  return readFileSync(path, "utf8").replace(/\r?\n$/, "");
}

/**
 * BBS_SYSOP_LOGIN + BBS_SYSOP_PASSWORD_FILE → the first owner: a built-in
 * account, its captain ("Sysop") and the owner role, in one transaction.
 */
export async function applyUnattendedOwner(
  db: Db,
  env: NodeJS.ProcessEnv,
  log: BootLog,
  opts: { authMode: AuthMode; now?: Date }
): Promise<UnattendedOutcome> {
  const rawLogin = env.BBS_SYSOP_LOGIN;
  const passwordFile = env.BBS_SYSOP_PASSWORD_FILE;
  if (!rawLogin && !passwordFile) return "not-requested";
  const skip = (reason: string, fields: Record<string, unknown> = {}): UnattendedOutcome => {
    log.warn({ ...fields, reason }, "unattended setup: sysop account NOT created");
    return "skipped";
  };
  try {
    if (!rawLogin || !passwordFile) return skip("BBS_SYSOP_LOGIN and BBS_SYSOP_PASSWORD_FILE must both be set");
    if (opts.authMode !== "local") {
      return skip("BBS_SYSOP_LOGIN needs built-in accounts (AUTH_MODE=local); with Firebase, sign in and use the setup code");
    }
    const loginName = normalizeLoginName(rawLogin);
    if (await isClaimed(db)) {
      // The normal state on every boot after the first: say so quietly.
      log.info({ loginName }, "unattended setup: this server already has an owner; BBS_SYSOP_LOGIN not applied");
      return "skipped";
    }
    const { profanityDenylist } = await getMetaSocialConfig(db, "");
    const nameProblem = loginNameProblem(loginName, profanityDenylist);
    if (nameProblem) return skip(nameProblem, { loginName });
    const captain = validateName(UNATTENDED_CAPTAIN_NAME, profanityDenylist);
    if (!captain.ok) return skip(`the captain name "${UNATTENDED_CAPTAIN_NAME}" is refused by this server's name rules`, { loginName });

    let password: string;
    try {
      password = readSecretFile(passwordFile);
    } catch (err) {
      // The error code only (ENOENT, EACCES): a message could quote the file.
      return skip("BBS_SYSOP_PASSWORD_FILE could not be read", { passwordFile, code: (err as NodeJS.ErrnoException).code ?? null });
    }
    const pwProblem = passwordProblem(password);
    if (pwProblem) return skip(`the password in BBS_SYSOP_PASSWORD_FILE is not usable: ${pwProblem}`, { passwordFile });

    const passwordHash = await passwordHashGate.run(() => hashPassword(password, randomBytes(PASSWORD_SALT_BYTES)));
    const created = await createOwnerUnattended(db, {
      loginName,
      passwordHash,
      captainName: captain.handle,
      clientFamily: "other",
      now: opts.now ?? new Date(),
    });
    if (!created) return skip("this server was claimed while the account was being prepared", { loginName });
    log.info({ loginName, uid: created.uid }, "unattended setup: sysop account created and made owner (BBS_SYSOP_LOGIN)");
    return "applied";
  } catch (err) {
    if (err instanceof SetupError && err.code === "LOGIN_TAKEN") {
      return skip(
        "an account with that login name already exists and was NOT made owner; if it is yours, run `bbs make-sysop <login>` on the server",
        { loginName: normalizeLoginName(rawLogin ?? "") }
      );
    }
    log.error({ err }, "unattended setup: sysop account NOT created (unexpected error; the server stays unclaimed)");
    return "skipped";
  }
}

/** BBS_NAME → the `site` settings' name, only while no `site` settings were ever saved. */
export async function applyUnattendedSiteName(db: Db, env: NodeJS.ProcessEnv, log: BootLog): Promise<UnattendedOutcome> {
  const name = env.BBS_NAME?.trim();
  if (!name) return "not-requested";
  try {
    // ANY stored version counts, active or not: someone has decided what
    // this BBS says about itself, and a restart must not undo it.
    const stored = await db
      .select({ id: gameConfig.id })
      .from(gameConfig)
      .where(and(eq(gameConfig.scope, SITE_CONFIG_SCOPE), eq(gameConfig.key, SITE_CONFIG_KEY)))
      .limit(1);
    if (stored.length > 0) {
      log.info({}, "unattended setup: site settings are already saved; BBS_NAME not applied");
      return "skipped";
    }
    const errors = validateSiteConfig({ ...DEFAULT_SITE_CONFIG, name });
    if (errors.length > 0) {
      log.warn({ reason: errors.join("; ") }, "unattended setup: BBS_NAME NOT applied");
      return "skipped";
    }
    // The config write path every setting uses: versioned, announced to the
    // other processes, and audited (here, since there is no console caller).
    await setGameConfig(db, {
      scope: SITE_CONFIG_SCOPE,
      key: SITE_CONFIG_KEY,
      value: { name },
      updatedBy: UNATTENDED_ACTOR,
      changeNote: "BBS_NAME (unattended setup)",
    });
    await db.insert(auditLog).values({
      actorUserId: UNATTENDED_ACTOR,
      action: "config.set",
      targetKind: "game_config",
      targetId: `${SITE_CONFIG_SCOPE}/${SITE_CONFIG_KEY}`,
      before: null,
      after: { name },
    });
    log.info({ name }, "unattended setup: BBS name saved (BBS_NAME)");
    return "applied";
  } catch (err) {
    log.error({ err }, "unattended setup: BBS_NAME NOT applied (unexpected error)");
    return "skipped";
  }
}

/** `small` | `medium` | `large` | a number of sectors → what `season.create` needs, or the reason it is not usable. */
export function parseFirstSeasonSize(raw: string | undefined): { sectorCount: number; maxPlayers: number } | { problem: string } {
  const value = (raw ?? "small").trim().toLowerCase();
  if (Object.hasOwn(FIRST_SEASON_PRESETS, value)) return { ...FIRST_SEASON_PRESETS[value as FirstSeasonPreset] };
  // `season.create`'s own bounds (routers/seasons.ts): 20 to 65,536 sectors.
  if (/^\d+$/.test(value)) {
    const sectorCount = Number(value);
    if (sectorCount >= 20 && sectorCount <= 65_536) {
      // One captain per twenty sectors, as in the presets; never fewer than ten.
      return { sectorCount, maxPlayers: Math.max(10, Math.round(sectorCount / 20)) };
    }
  }
  return { problem: "BBS_FIRST_SEASON_SIZE must be small, medium, large, or a number of sectors from 20 to 65536" };
}

/** A season id from its name: lower-case letters, digits and dashes (`season.create`'s rule). */
export function firstSeasonId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return slug.length >= 3 ? slug : "season-1";
}

/**
 * BBS_FIRST_SEASON_NAME (+ SIZE, DAYS) → the first season, through the same
 * `createSeason` the console calls, only while no season exists. A large
 * galaxy is handed to the worker exactly as from the console.
 */
export async function applyUnattendedFirstSeason(db: Db, env: NodeJS.ProcessEnv, log: BootLog): Promise<UnattendedOutcome> {
  const name = env.BBS_FIRST_SEASON_NAME?.trim();
  if (!name) return "not-requested";
  const skip = (reason: string, fields: Record<string, unknown> = {}): UnattendedOutcome => {
    log.warn({ ...fields, reason }, "unattended setup: first season NOT created");
    return "skipped";
  };
  try {
    const existing = await db.select({ id: seasons.id }).from(seasons).limit(1);
    if (existing.length > 0) {
      log.info({}, "unattended setup: a season already exists; BBS_FIRST_SEASON_NAME not applied");
      return "skipped";
    }
    if (name.length < 3 || name.length > 64) return skip("BBS_FIRST_SEASON_NAME must be 3 to 64 characters");
    const size = parseFirstSeasonSize(env.BBS_FIRST_SEASON_SIZE);
    if ("problem" in size) return skip(size.problem);
    let durationDays: number | undefined;
    if (env.BBS_FIRST_SEASON_DAYS !== undefined && env.BBS_FIRST_SEASON_DAYS.trim() !== "") {
      const days = Number(env.BBS_FIRST_SEASON_DAYS.trim());
      if (!Number.isInteger(days) || days < 1 || days > 365) return skip("BBS_FIRST_SEASON_DAYS must be a whole number from 1 to 365");
      durationDays = days;
    }
    const id = firstSeasonId(name);
    // A galaxy with this id and no season: an earlier attempt was cut short
    // (the process was stopped while the galaxy was being generated). Do not
    // pile a second attempt on top of it.
    const leftover = await db.select({ id: galaxies.id }).from(galaxies).where(eq(galaxies.id, id)).limit(1);
    if (leftover.length > 0) {
      return skip("a galaxy with this id exists already, left by an interrupted attempt; create the season in the console under another name", { id });
    }
    const market = await getMarketCatalog(db, id); // global rows resolve for any galaxy id
    const created = await createSeason(db, {
      adminUserId: UNATTENDED_ACTOR,
      id,
      name,
      seed: randomBytes(8).toString("hex"),
      sectorCount: size.sectorCount,
      maxPlayers: size.maxPlayers,
      ...(durationDays === undefined ? {} : { durationDays }),
      market,
    });
    log.info(
      { seasonId: created.seasonId, sectorCount: size.sectorCount, maxPlayers: size.maxPlayers, durationDays: durationDays ?? null, deferred: created.deferred },
      created.deferred
        ? "unattended setup: first season created; its galaxy is being built by the worker (BBS_FIRST_SEASON_NAME)"
        : "unattended setup: first season created and open (BBS_FIRST_SEASON_NAME)"
    );
    return "applied";
  } catch (err) {
    log.error({ err }, "unattended setup: first season NOT created (unexpected error)");
    return "skipped";
  }
}
