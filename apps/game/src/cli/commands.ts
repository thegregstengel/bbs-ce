/**
 * The `bbs` command — what a sysop can do from a shell on the server when the
 * console cannot help (self-contained BBS plan §6.6):
 *
 *   bbs status                  what this server is and what is in it; no
 *                               secrets, made to be pasted into a bug report
 *   bbs version                 the server's version
 *   bbs setup-code              a NEW one-time setup code for an unclaimed
 *                               server (the one in the log stops working)
 *   bbs reset-password <login>  a one-time reset code for an account — the
 *                               way back for a sole owner who forgot their
 *                               password, whom nobody in the console outranks
 *   bbs make-sysop <login>      give an existing account the owner role
 *
 * (`backup`, `restore` and `psql` in the plan belong to the image, not here.)
 *
 * It talks to the DATABASE, not to the running game, with the game's own
 * repository functions — so it works while the game is down, and what it
 * writes is what the game reads: a setup code made here is honoured by the
 * running game at once, because the game keeps only the code's hash, in the
 * database (repos/setup.ts).
 *
 * WHO MAY RUN IT: whoever has a shell in the container and the database's
 * credentials. That person can already read and rewrite every row, so the
 * command adds no power — it makes the safe way the easy way, and it leaves
 * a record: `reset-password` and `make-sysop` each write an `audit_log` row
 * whose actor is the CLI (`CLI_ACTOR`). `setup-code` writes none, as the
 * boot-time code does not: on an unclaimed server there is nobody to audit.
 *
 * No command here deletes or overwrites anything a player made, so none asks
 * for a typed confirmation (the repo's rule for destructive operations; the
 * image's `restore` is where it applies).
 *
 * This file is the commands — pure enough to test: arguments in, lines out,
 * an exit code back. cli.ts is the few lines that connect it to a process.
 */
import { eq, sql } from "drizzle-orm";
import { normalizeLoginName } from "@bbs/contracts";
import { auditLog, localAccounts, type Db } from "@bbs/db";
import { getSiteConfig, resolveSelfHosted } from "@bbs/jobs";
import { RESET_CODE_MAX_ATTEMPTS } from "../auth/resetCode.js";
import { SETUP_CODE_MAX_ATTEMPTS } from "../auth/setupCode.js";
import { resolveAuthMode } from "../auth/verifier.js";
import { issueResetCode } from "../repos/localAccountAdmin.js";
import { CLI_ACTOR } from "../repos/localAccounts.js";
import { grantOwnerFromShell, issueSetupCode } from "../repos/setup.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface CliDeps {
  /** Opened on first use, so `version` and `help` need no database. */
  db: () => Db;
  env: NodeJS.ProcessEnv;
  io: CliIo;
  now?: () => Date;
}

export const CLI_USAGE = [
  "Usage: bbs <command>",
  "",
  "  status                   what this server is and what is in it (no secrets)",
  "  version                  the server's version",
  "  setup-code               a new one-time setup code, while the server has no owner",
  "  reset-password <login>   a one-time code to set a new password for an account",
  "  make-sysop <login>       give an existing account the owner role",
];

/** Exit codes: 0 done, 1 could not do it (the reason is on stderr), 2 wrong usage. */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [command, ...args] = argv;
  const now = deps.now ?? (() => new Date());
  switch (command) {
    case "status":
      return expectArgs(args, 0, deps) ?? status(deps);
    case "version":
      return expectArgs(args, 0, deps) ?? version(deps);
    case "setup-code":
      return expectArgs(args, 0, deps) ?? setupCodeCommand(deps, now());
    case "reset-password":
      return expectArgs(args, 1, deps) ?? resetPassword(deps, args[0]!, now());
    case "make-sysop":
      return expectArgs(args, 1, deps) ?? makeSysop(deps, args[0]!);
    case "help":
    case "--help":
    case "-h":
      for (const line of CLI_USAGE) deps.io.out(line);
      return 0;
    default:
      if (command !== undefined) deps.io.err(`bbs: unknown command ${JSON.stringify(command)}`);
      for (const line of CLI_USAGE) deps.io.err(line);
      return 2;
  }
}

function expectArgs(args: string[], count: number, deps: CliDeps): number | null {
  if (args.length === count) return null;
  deps.io.err(count === 0 ? "bbs: this command takes no arguments" : "bbs: this command takes exactly one argument, the login name");
  for (const line of CLI_USAGE) deps.io.err(line);
  return 2;
}

function versionOf(env: NodeJS.ProcessEnv): string {
  return env.BBS_VERSION ? env.BBS_VERSION : "unknown (BBS_VERSION is not set)";
}

function version(deps: CliDeps): number {
  deps.io.out(versionOf(deps.env));
  return 0;
}

/** A setting that stops the game's boot when mistyped is shown here as what it is, not as a crash. */
function describe(read: () => string): string {
  try {
    return read();
  } catch (err) {
    return `INVALID — ${err instanceof Error ? err.message : String(err)}`;
  }
}

type Row = Record<string, unknown>;

/** One row of counts. Everything here is a number, a name the sysop chose, or a yes/no. */
async function status(deps: CliDeps): Promise<number> {
  const db = deps.db();
  const line = (label: string, value: string) => deps.io.out(`${`${label}:`.padEnd(16)}${value}`);
  deps.io.out("Big Bang Smugglers BBS — status");
  line("version", versionOf(deps.env));
  line("self-hosted", describe(() => (resolveSelfHosted(deps.env) ? "yes" : "no (SELF_HOSTED is not 1)")));
  line("auth mode", describe(() => (resolveAuthMode(deps.env) === "local" ? "local (built-in accounts)" : "firebase")));

  const [counts] = (await db.execute(sql`
    select
      (select count(*)::int from admin_users) as admins,
      (select count(*)::int from admin_users where role = 'owner') as owners,
      (select count(*)::int from local_accounts) as accounts,
      (select count(*)::int from local_accounts where disabled_at is not null) as disabled,
      (select count(*)::int from users) as captains,
      (select count(*)::int from seasons where status = 'active') as seasons_open,
      (select count(*)::int from seasons where status = 'creating') as seasons_building,
      (select count(*)::int from seasons where status not in ('active', 'creating')) as seasons_other,
      (select count(*)::int from players where left_at is null) as enrolled
  `)) as unknown as Row[];
  const n = (key: string) => Number(counts?.[key] ?? 0);

  const [code] = (await db.execute(sql`select attempts, issued_by, created_at from setup_code`)) as unknown as Row[];
  line("claimed", n("admins") > 0 ? `yes — ${n("owners")} owner(s), ${n("admins")} console user(s) in all` : "NO — waiting for the setup code");
  line(
    "setup code",
    code
      ? `waiting (made by ${String(code.issued_by)} at ${new Date(code.created_at as string).toISOString()}, ${Number(code.attempts)} of ${SETUP_CODE_MAX_ATTEMPTS} tries used)`
      : "none"
  );
  // The name and the policy only — never the invite code.
  const site = await getSiteConfig(db).catch(() => null);
  line("BBS name", site ? site.name || "(not set)" : "(the stored site settings are invalid)");
  line("sign-up", site ? { open: "open", code: "invite code", closed: "closed" }[site.signUp] : "(unknown)");
  line("accounts", `${n("accounts")} built-in (${n("disabled")} disabled)`);
  line("captains", String(n("captains")));
  line("seasons", `${n("seasons_open")} open, ${n("seasons_building")} being built, ${n("seasons_other")} ended or archived`);
  line("enrolled", `${n("enrolled")} captain(s) in a season`);
  return 0;
}

async function setupCodeCommand(deps: CliDeps, now: Date): Promise<number> {
  const code = await issueSetupCode(deps.db(), { issuedBy: "cli", now });
  if (!code) {
    deps.io.err("bbs: this server already has an owner; there is nothing to set up.");
    deps.io.err("     To give another account the owner role: bbs make-sysop <login>");
    return 1;
  }
  deps.io.out(`Setup code:  ${code}`);
  deps.io.out("Enter it on the setup page (/admin/setup). It replaces any earlier code — the one in the server log no longer works —");
  deps.io.out(`and it stops working after ${SETUP_CODE_MAX_ATTEMPTS} tries or when the server is restarted.`);
  return 0;
}

async function findAccount(db: Db, login: string): Promise<{ uid: string; loginName: string } | null> {
  const [account] = await db
    .select({ uid: localAccounts.uid, loginName: localAccounts.loginName })
    .from(localAccounts)
    .where(eq(localAccounts.loginName, normalizeLoginName(login)))
    .limit(1);
  return account ?? null;
}

function noSuchAccount(deps: CliDeps, login: string): number {
  deps.io.err(`bbs: no built-in account has the login name ${JSON.stringify(normalizeLoginName(login))}.`);
  return 1;
}

async function resetPassword(deps: CliDeps, login: string, now: Date): Promise<number> {
  const db = deps.db();
  const account = await findAccount(db, login);
  if (!account) return noSuchAccount(deps, login);
  // The console's own function, with the CLI as issuer: the password and the
  // sessions are untouched until the code is redeemed.
  const issued = await issueResetCode(db, { uid: account.uid, issuedBy: CLI_ACTOR, now });
  if (!issued) return noSuchAccount(deps, login);
  await db.insert(auditLog).values({
    actorUserId: CLI_ACTOR,
    action: "accounts.issueResetCode",
    targetKind: "local_account",
    targetId: account.uid,
    before: null,
    // As the console records it: the row id and the expiry. NOT the code, NOT its hash.
    after: { resetCodeId: issued.codeId, expiresAt: issued.expiresAt.toISOString(), via: "bbs reset-password" },
  });
  deps.io.out(`Reset code for ${account.loginName}:  ${issued.code}`);
  deps.io.out(`Good until ${issued.expiresAt.toISOString()}, for ${RESET_CODE_MAX_ATTEMPTS} tries, once. It replaces any earlier reset code for this account.`);
  deps.io.out("The password does not change until the code is used: with the login name and a new password (auth.redeemResetCode).");
  return 0;
}

async function makeSysop(deps: CliDeps, login: string): Promise<number> {
  const db = deps.db();
  const account = await findAccount(db, login);
  if (!account) return noSuchAccount(deps, login);
  const granted = await grantOwnerFromShell(db, { uid: account.uid, actor: CLI_ACTOR });
  if (granted === "no-captain") {
    deps.io.err(`bbs: ${account.loginName} has not chosen a captain name yet. Sign in to the game once with that account, then run this again.`);
    return 1;
  }
  deps.io.out(
    granted.before === "owner"
      ? `${account.loginName} is already an owner; nothing changed.`
      : `${account.loginName} is now an owner${granted.before ? ` (was ${granted.before})` : ""}.`
  );
  return 0;
}
