/**
 * The `bbs` command (cli/commands.ts, cli.ts) against a database of its own:
 * every command, what it prints, what it writes, and what it must never print.
 *
 * Most tests call `runCli` directly — arguments in, lines out, an exit code
 * back. The last block runs the real entry point as a child process, to hold
 * the part `runCli` cannot: that the process connects, prints, sets its exit
 * code and actually exits.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { adminUsers, auditLog, authResetCodes, createDb, localAccounts, setupCode, users, type Db } from "@bbs/db";
import { setGameConfig } from "@bbs/jobs";
import { hashPassword, PASSWORD_SALT_BYTES } from "../auth/password.js";
import { hashResetCode, normalizeResetCode } from "../auth/resetCode.js";
import { CLI_USAGE, runCli } from "../cli/commands.js";
import { issueResetCode } from "../repos/localAccountAdmin.js";
import { CLI_ACTOR, LocalAuthError, createAccountWithSession, redeemResetCode, signInWithPassword } from "../repos/localAccounts.js";
import { admitSetupCode, createOwnerUnattended } from "../repos/setup.js";
import { createScratchDatabase, type ScratchDatabase } from "./support/scratch-db.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let scratch: ScratchDatabase;
let db: Db;

beforeAll(async () => {
  scratch = await createScratchDatabase("cli");
  db = createDb(scratch.url);
});

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await scratch?.drop();
});

// ── helpers ────────────────────────────────────────────────────────────────

const ENV = { SELF_HOSTED: "1", AUTH_MODE: "local", BBS_VERSION: "3.2.0" };

/** Run one command; collect what it printed. `db` is only opened if the command asks for it. */
async function bbs(args: string[], env: NodeJS.ProcessEnv = ENV) {
  const out: string[] = [];
  const err: string[] = [];
  let opened = false;
  const code = await runCli(args, {
    db: () => {
      opened = true;
      return db;
    },
    env,
    io: { out: (line) => void out.push(line), err: (line) => void err.push(line) },
  });
  return { code, out, err, opened, stdout: out.join("\n"), stderr: err.join("\n") };
}

const CODE = /[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}/;
const PASSWORD = "the original long password";
const NEW_PASSWORD = "a brand new long password";
const auditFor = (action: string) => db.select().from(auditLog).where(and(eq(auditLog.action, action), eq(auditLog.actorUserId, CLI_ACTOR)));

async function account(loginName: string, captain: string | null) {
  const session = await createAccountWithSession(db, { loginName, password: PASSWORD, clientFamily: "other", now: new Date() });
  if (captain) await db.insert(users).values({ id: session.uid, displayName: captain });
  return session.uid;
}

// ── the tests ──────────────────────────────────────────────────────────────

describe("usage", () => {
  it("version and help need no database", async () => {
    expect(await bbs(["version"])).toMatchObject({ code: 0, out: ["3.2.0"], opened: false });
    expect(await bbs(["version"], {})).toMatchObject({ code: 0, out: ["unknown (BBS_VERSION is not set)"], opened: false });
    expect(await bbs(["help"])).toMatchObject({ code: 0, out: CLI_USAGE, opened: false });
  });

  it("an unknown command or the wrong number of arguments is exit 2, with the usage, and touches nothing", async () => {
    for (const args of [[], ["frobnicate"], ["status", "extra"], ["reset-password"], ["make-sysop", "a", "b"], ["setup-code", "now"]]) {
      const run = await bbs(args);
      expect(run).toMatchObject({ code: 2, out: [], opened: false });
      expect(run.stderr).toContain("Usage: bbs <command>");
    }
  });
});

describe("on an unclaimed server", () => {
  it("status says so, in plain lines", async () => {
    const run = await bbs(["status"]);
    expect(run.code).toBe(0);
    expect(run.out).toEqual([
      "Big Bang Smugglers BBS — status",
      "version:        3.2.0",
      "self-hosted:    yes",
      "auth mode:      local (built-in accounts)",
      "claimed:        NO — waiting for the setup code",
      "setup code:     none",
      "BBS name:       (not set)",
      "sign-up:        open",
      "accounts:       0 built-in (0 disabled)",
      "captains:       0",
      "seasons:        0 open, 0 being built, 0 ended or archived",
      "enrolled:       0 captain(s) in a season",
    ]);
  });

  it("status shows a mistyped setting as what it is instead of failing", async () => {
    const run = await bbs(["status"], { SELF_HOSTED: "yes", AUTH_MODE: "locl" });
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/self-hosted: {4}INVALID — SELF_HOSTED must be "1" or unset/);
    expect(run.stdout).toMatch(/auth mode: {6}INVALID — AUTH_MODE must be "firebase" or "local"/);
    expect(run.stdout).toContain("version:        unknown (BBS_VERSION is not set)");
  });

  it("setup-code prints a code that works, and each run replaces the last", async () => {
    const first = await bbs(["setup-code"]);
    expect(first.code).toBe(0);
    const code = first.out[0]!.match(CODE)![0];
    expect(first.out[0]).toBe(`Setup code:  ${code}`);
    expect(await db.select().from(setupCode)).toMatchObject([{ issuedBy: "cli", attempts: 0, codeHash: hashResetCode(normalizeResetCode(code)!) }]);
    expect((await bbs(["status"])).stdout).toMatch(/setup code: {5}waiting \(made by cli at \d{4}-\d\d-\d\dT[\d:.]+Z, 0 of 50 tries used\)/);

    const second = await bbs(["setup-code"]);
    const newer = second.out[0]!.match(CODE)![0];
    expect(newer).not.toBe(code);
    // The running game keeps nothing in memory: the database row IS the code.
    await expect(admitSetupCode(db, code)).rejects.toMatchObject({ code: "CODE_INVALID" });
    await expect(admitSetupCode(db, newer)).resolves.toBe(hashResetCode(normalizeResetCode(newer)!));
    // status never prints a code — only that one is waiting.
    const status = await bbs(["status"]);
    expect(status.stdout).not.toMatch(CODE);
    expect(status.stdout).toContain("2 of 50 tries used");
    // No audit row: on an unclaimed server there is nobody to audit.
    expect(await db.select().from(auditLog)).toEqual([]);
  });
});

describe("on a claimed server", () => {
  let ownerUid = "";

  it("setup-code refuses: there is nothing to set up", async () => {
    const passwordHash = await hashPassword(PASSWORD, randomBytes(PASSWORD_SALT_BYTES));
    ownerUid = (await createOwnerUnattended(db, { loginName: "headsysop", passwordHash, captainName: "Sysop", clientFamily: "other", now: new Date() }))!.uid;
    const run = await bbs(["setup-code"]);
    expect(run).toMatchObject({ code: 1, out: [] });
    expect(run.stderr).toContain("this server already has an owner");
    expect(await db.select().from(setupCode)).toEqual([]);
  });

  it("reset-password: the way back for a sole owner — a code that works, and an audit row with no secret", async () => {
    // Why the CLI is needed at all: nobody on the roster outranks an owner, so a
    // code issued for the owner by anyone who is not allowed to manage them is void.
    const stranger = await account("stranger", "Stranger");
    const forged = (await issueResetCode(db, { uid: ownerUid, issuedBy: stranger, now: new Date() }))!;
    await expect(redeemResetCode(db, { loginName: "headsysop", code: forged.code, newPassword: NEW_PASSWORD, now: new Date() })).rejects.toBeInstanceOf(LocalAuthError);

    const run = await bbs(["reset-password", " HeadSysop "]);
    expect(run.code).toBe(0);
    const code = run.out[0]!.match(CODE)![0];
    expect(run.out[0]).toBe(`Reset code for headsysop:  ${code}`);
    // Issued by the CLI, stored as a hash, replacing the earlier open code.
    const open = await db.select().from(authResetCodes).where(eq(authResetCodes.uid, ownerUid));
    expect(open).toMatchObject([{ issuedBy: CLI_ACTOR, codeHash: hashResetCode(normalizeResetCode(code)!), usedAt: null }]);

    const audit = await auditFor("accounts.issueResetCode");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetKind: "local_account", targetId: ownerUid, after: { resetCodeId: open[0]!.id, via: "bbs reset-password" } });
    const record = JSON.stringify(audit);
    expect(record).not.toContain(code);
    expect(record).not.toContain(open[0]!.codeHash);

    // Nothing changed yet: the old password still signs in.
    await expect(signInWithPassword(db, { loginName: "headsysop", password: PASSWORD, clientFamily: "other", now: new Date() })).resolves.toMatchObject({ uid: ownerUid });
    // The code sets a new password — for an OWNER, with no console user involved.
    await expect(redeemResetCode(db, { loginName: "headsysop", code, newPassword: NEW_PASSWORD, now: new Date() })).resolves.toBe(ownerUid);
    await expect(signInWithPassword(db, { loginName: "headsysop", password: NEW_PASSWORD, clientFamily: "other", now: new Date() })).resolves.toMatchObject({ uid: ownerUid });
    await expect(signInWithPassword(db, { loginName: "headsysop", password: PASSWORD, clientFamily: "other", now: new Date() })).rejects.toBeInstanceOf(LocalAuthError);
  });

  it("reset-password for a login that does not exist: exit 1, nothing written", async () => {
    const before = (await db.select().from(auditLog)).length;
    const run = await bbs(["reset-password", "nobody-here"]);
    expect(run).toMatchObject({ code: 1, out: [] });
    expect(run.stderr).toBe('bbs: no built-in account has the login name "nobody-here".');
    expect(await db.select().from(auditLog)).toHaveLength(before);
  });

  it("make-sysop: an existing account with a captain becomes owner, with an audit row; twice changes nothing", async () => {
    expect((await bbs(["make-sysop", "nobody-here"])).code).toBe(1);

    await account("fresh", null);
    const noCaptain = await bbs(["make-sysop", "fresh"]);
    expect(noCaptain.code).toBe(1);
    expect(noCaptain.stderr).toContain("fresh has not chosen a captain name yet");

    const [stranger] = await db.select().from(localAccounts).where(eq(localAccounts.loginName, "stranger"));
    const run = await bbs(["make-sysop", "Stranger"]);
    expect(run).toMatchObject({ code: 0, out: ["stranger is now an owner."] });
    expect(await db.select().from(adminUsers).where(eq(adminUsers.userId, stranger!.uid))).toMatchObject([{ role: "owner", createdBy: CLI_ACTOR }]);
    expect(await auditFor("admins.grant")).toMatchObject([{ targetKind: "admin_user", targetId: stranger!.uid, before: null, after: { role: "owner", via: "bbs make-sysop" } }]);

    expect(await bbs(["make-sysop", "stranger"])).toMatchObject({ code: 0, out: ["stranger is already an owner; nothing changed."] });
    expect(await auditFor("admins.grant")).toHaveLength(1);

    // Someone already on the roster in a lower role is raised, and the record says from what.
    const viewer = await account("watcher", "Watcher");
    await db.insert(adminUsers).values({ userId: viewer, role: "viewer", createdBy: ownerUid });
    expect(await bbs(["make-sysop", "watcher"])).toMatchObject({ code: 0, out: ["watcher is now an owner (was viewer)."] });
    expect((await auditFor("admins.grant")).at(-1)).toMatchObject({ targetId: viewer, before: { role: "viewer" } });
    expect(await db.select().from(adminUsers)).toHaveLength(3);
  });

  it("status counts what is there and prints no secret", async () => {
    const INVITE = "only-for-friends-2026";
    await setGameConfig(db, { scope: "global", key: "site", value: { name: "Rusty Nebula BBS", signUp: "code", inviteCode: INVITE }, updatedBy: ownerUid });
    await db.update(localAccounts).set({ disabledAt: new Date() }).where(eq(localAccounts.loginName, "fresh"));
    const run = await bbs(["status"]);
    expect(run.code).toBe(0);
    expect(run.out.slice(4)).toEqual([
      "claimed:        yes — 3 owner(s), 3 console user(s) in all",
      "setup code:     none",
      "BBS name:       Rusty Nebula BBS",
      "sign-up:        invite code",
      "accounts:       4 built-in (1 disabled)",
      "captains:       3",
      "seasons:        0 open, 0 being built, 0 ended or archived",
      "enrolled:       0 captain(s) in a season",
    ]);
    const rows = await db.select().from(localAccounts);
    for (const secret of [INVITE, PASSWORD, NEW_PASSWORD, ...rows.map((r) => r.passwordHash), ...rows.map((r) => r.uid)]) {
      expect(run.stdout).not.toContain(secret);
    }
    expect(run.stdout).not.toMatch(CODE);
  });
});

describe("the real entry point, as a process", () => {
  const run = promisify(execFile);
  const entry = fileURLToPath(new URL("../cli.ts", import.meta.url));
  // The source through tsx, so the test does not depend on a build being current.
  const spawn = (args: string[], env: NodeJS.ProcessEnv) =>
    run(process.execPath, ["--import", "tsx", entry, ...args], { env: { PATH: process.env.PATH, ...env } }).then(
      (ok) => ({ code: 0, ...ok }),
      (failed: { code: number; stdout: string; stderr: string }) => failed
    );

  it("status: connects, prints, exits 0", async () => {
    const result = await spawn(["status"], { ...ENV, DATABASE_URL: scratch.url });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("claimed:        yes — 3 owner(s), 3 console user(s) in all");
    expect(result.stderr).toBe("");
  });

  it("wrong usage exits 2 without a database; a database that is not there exits 1 with one line", async () => {
    const usage = await spawn(["frobnicate"], {});
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain('bbs: unknown command "frobnicate"');

    const noUrl = await spawn(["status"], {});
    expect(noUrl.code).toBe(1);
    expect(noUrl.stderr.trim()).toBe("bbs: DATABASE_URL is not set");

    const down = await spawn(["setup-code"], { DATABASE_URL: "postgres://bbs:bbs@127.0.0.1:1/nowhere" });
    expect(down.code).toBe(1);
    expect(down.stderr.trim().split("\n")).toHaveLength(1);
    expect(down.stderr).toMatch(/^bbs: /);
    expect(down.stdout).toBe("");
  });
});
