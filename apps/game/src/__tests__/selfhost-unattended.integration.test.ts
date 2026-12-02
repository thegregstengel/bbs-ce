/**
 * The other ways a self-hosted server gets its owner, name and first season —
 * and the "building" state — against a database of its own:
 *
 *   1. bring-your-own Firebase: the setup code makes the SIGNED-IN caller owner;
 *   2. the unattended variables (selfhost/unattended.ts): applied once, never
 *      over a human's choice, never promoting an existing account, never
 *      logging a secret, and never stopping the boot on a bad value;
 *   3. a galaxy above the inline ceiling: `setup.status` says `building`, and
 *      the self-hosted worker's sweep builds it without the three-minute wait
 *      — while the hosted sweep still waits, and an in-request build is left
 *      alone either way.
 *
 * Nothing here needs a server process: the unattended functions take the
 * database, an environment and a logger; the claim is called through the
 * router with a context built by hand (the Firebase verifier is not under
 * test — what the claim does with a verified uid is).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { adminUsers, auditLog, authSessions, createDb, galaxies, gameConfig, localAccounts, seasons, sectors, setupCode, users, type Db } from "@bbs/db";
import { createCallerFactory, FIRST_SEASON_PRESETS } from "@bbs/contracts";
import { getMarketCatalog, resumeStuckGenerations } from "@bbs/jobs";
import { SETUP_CODE_LOG_PREFIX } from "../auth/setupCode.js";
import { signInWithPassword } from "../repos/localAccounts.js";
import { issueSetupCode, readSetupState } from "../repos/setup.js";
import { appRouter } from "../router.js";
import { finishSelfHostedBoot, prepareSelfHostedServer } from "../selfhost/boot.js";
import {
  applyUnattendedFirstSeason,
  applyUnattendedOwner,
  applyUnattendedSiteName,
  firstSeasonId,
  parseFirstSeasonSize,
} from "../selfhost/unattended.js";
import { createScratchDatabase, type ScratchDatabase } from "./support/scratch-db.js";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 120_000 });

let scratch: ScratchDatabase;
let db: Db;
let dir = "";
const savedSelfHosted = process.env.SELF_HOSTED;

beforeAll(async () => {
  process.env.SELF_HOSTED = "1";
  scratch = await createScratchDatabase("unattended");
  db = createDb(scratch.url);
  dir = mkdtempSync(join(tmpdir(), "bbs-selfhost-unattended-"));
});

afterAll(async () => {
  if (savedSelfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = savedSelfHosted;
  await db?.$client.end({ timeout: 5 });
  await scratch?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// ── helpers ────────────────────────────────────────────────────────────────

/** A logger that keeps what it was told, level by level. */
function recorder() {
  const lines: Array<{ level: "info" | "warn" | "error"; fields: Record<string, unknown>; msg: string }> = [];
  const at = (level: "info" | "warn" | "error") => (fields: unknown, msg: string) => void lines.push({ level, fields: fields as Record<string, unknown>, msg });
  return { lines, info: at("info"), warn: at("warn"), error: at("error"), text: () => JSON.stringify(lines) };
}

function secretFile(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

const createCaller = createCallerFactory(appRouter);
/** A caller as the Firebase verifier would present it: a verified uid (or none), and NO built-in accounts on the context. */
function firebaseCaller(uid: string | null) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: false, emailVerified: !!uid, signInProvider: uid ? "google.com" : null, email: uid ? `${uid}@example.test` : null },
  });
}

const adminRows = () => db.select().from(adminUsers);
const unclaim = async () => {
  await db.delete(adminUsers);
  await db.delete(setupCode);
};
const PASSWORD = "an unattended sysop password";

// ── 1. bring-your-own Firebase ─────────────────────────────────────────────

describe("setup.claim with bring-your-own Firebase", () => {
  it("needs a signed-in caller, and a captain name only when the account has none", async () => {
    const code = (await issueSetupCode(db, { issuedBy: "boot", now: new Date() }))!;
    await expect(firebaseCaller(null).setup.status()).resolves.toEqual({ claimed: false, hasSeason: false, building: false, authMode: "firebase" });

    await expect(firebaseCaller(null).setup.claim({ code })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Sign in first, then enter the setup code." });
    const uid = `fb-${randomUUID().slice(0, 12)}`;
    // No captain yet and no name sent: refused, nothing created, and the code is still good.
    await expect(firebaseCaller(uid).setup.claim({ code })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Choose a captain name." });
    expect(await adminRows()).toEqual([]);
    expect(await db.select().from(setupCode)).toHaveLength(1);
    // A wrong code, signed in or not, is the usual single answer.
    await expect(firebaseCaller(uid).setup.claim({ code: "0000-0000-0000-0000", captainName: "Fire Sysop" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await expect(firebaseCaller(uid).setup.claim({ code, captainName: "Fire Sysop" })).resolves.toEqual({ userId: uid, role: "owner", session: null });
    expect(await adminRows()).toMatchObject([{ userId: uid, role: "owner", createdBy: "setup-claim" }]);
    expect(await db.select().from(users).where(eq(users.id, uid))).toMatchObject([{ displayName: "Fire Sysop", email: `${uid}@example.test` }]);
    // No built-in account was made: Firebase holds the sign-in.
    expect(await db.select().from(localAccounts)).toEqual([]);
    expect(await db.select().from(setupCode)).toEqual([]);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "setup.claim"));
    expect(audit).toMatchObject({ actorUserId: uid, targetId: uid, after: { role: "owner", via: "setup-code", authMode: "firebase" } });

    // Claimed: the same code, from anyone, is dead.
    await expect(firebaseCaller(`fb-${randomUUID().slice(0, 12)}`).setup.claim({ code, captainName: "Too Late" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await adminRows()).toHaveLength(1);
    await expect(firebaseCaller(null).site.info()).resolves.toMatchObject({ signUp: "open" });
  });

  it("an account that already has a captain keeps it", async () => {
    await unclaim();
    const code = (await issueSetupCode(db, { issuedBy: "boot", now: new Date() }))!;
    const uid = `fb-${randomUUID().slice(0, 12)}`;
    await firebaseCaller(uid).player.bootstrap({ displayName: "Old Hand" });
    await expect(firebaseCaller(uid).setup.claim({ code })).resolves.toMatchObject({ userId: uid, role: "owner" });
    expect(await db.select().from(users).where(eq(users.id, uid))).toMatchObject([{ displayName: "Old Hand" }]);
    await unclaim();
  });
});

// ── 2. the unattended variables ────────────────────────────────────────────

describe("BBS_SYSOP_LOGIN + BBS_SYSOP_PASSWORD_FILE", () => {
  const local = { authMode: "local" as const };

  it("does nothing, silently, when not asked", async () => {
    const log = recorder();
    await expect(applyUnattendedOwner(db, {}, log, local)).resolves.toBe("not-requested");
    expect(log.lines).toEqual([]);
  });

  it("a bad value is logged and skipped — never thrown, never an owner", async () => {
    const good = secretFile("good", `${PASSWORD}\n`);
    const cases: Array<[env: NodeJS.ProcessEnv, mode: "local" | "firebase", reason: RegExp]> = [
      [{ BBS_SYSOP_LOGIN: "sysop" }, "local", /must both be set/],
      [{ BBS_SYSOP_PASSWORD_FILE: good }, "local", /must both be set/],
      [{ BBS_SYSOP_LOGIN: "sysop", BBS_SYSOP_PASSWORD_FILE: good }, "firebase", /needs built-in accounts/],
      [{ BBS_SYSOP_LOGIN: "no spaces!", BBS_SYSOP_PASSWORD_FILE: good }, "local", /^Login name must be 3-24 characters/],
      [{ BBS_SYSOP_LOGIN: "sysop", BBS_SYSOP_PASSWORD_FILE: join(dir, "missing") }, "local", /could not be read/],
      [{ BBS_SYSOP_LOGIN: "sysop", BBS_SYSOP_PASSWORD_FILE: dir }, "local", /could not be read/],
      [{ BBS_SYSOP_LOGIN: "sysop", BBS_SYSOP_PASSWORD_FILE: secretFile("short", "hunter2\n") }, "local", /Password must be 10-200 characters/],
      [{ BBS_SYSOP_LOGIN: "sysop", BBS_SYSOP_PASSWORD_FILE: secretFile("empty", "") }, "local", /Password must be 10-200 characters/],
    ];
    for (const [env, authMode, reason] of cases) {
      const log = recorder();
      await expect(applyUnattendedOwner(db, env, log, { authMode })).resolves.toBe("skipped");
      expect(log.lines).toHaveLength(1);
      expect(log.lines[0]).toMatchObject({ level: "warn", msg: "unattended setup: sysop account NOT created" });
      expect(String(log.lines[0]!.fields.reason)).toMatch(reason);
      // Neither the password nor the content of any file is ever in a log line.
      expect(log.text()).not.toContain(PASSWORD);
      expect(log.text()).not.toContain("hunter2");
    }
    expect(await adminRows()).toEqual([]);
    expect(await db.select().from(localAccounts)).toEqual([]);
  });

  it("creates the account, its captain and the owner role — once", async () => {
    // A code from an earlier boot is waiting; claiming by variable makes it void.
    await issueSetupCode(db, { issuedBy: "boot", now: new Date() });
    const env = { BBS_SYSOP_LOGIN: "  HeadSysop ", BBS_SYSOP_PASSWORD_FILE: secretFile("pw", `${PASSWORD}\r\n`) };
    const log = recorder();
    await expect(applyUnattendedOwner(db, env, log, local)).resolves.toBe("applied");
    expect(log.lines).toMatchObject([{ level: "info", msg: "unattended setup: sysop account created and made owner (BBS_SYSOP_LOGIN)" }]);
    expect(log.text()).not.toContain(PASSWORD);

    const [account] = await db.select().from(localAccounts);
    expect(account).toMatchObject({ loginName: "headsysop" });
    expect(await adminRows()).toMatchObject([{ userId: account!.uid, role: "owner", createdBy: "env-setup" }]);
    expect(await db.select().from(users).where(eq(users.id, account!.uid))).toMatchObject([{ displayName: "Sysop" }]);
    expect(await db.select().from(setupCode)).toEqual([]);
    // Nobody signed in, so there is no session lying about.
    expect(await db.select().from(authSessions).where(eq(authSessions.uid, account!.uid))).toEqual([]);
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "setup.claim"));
    expect(audit.at(-1)).toMatchObject({ actorUserId: "env-setup", targetId: account!.uid, after: { role: "owner", via: "unattended", authMode: "local" } });
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);

    // The password is the file's text without its line break.
    await expect(signInWithPassword(db, { loginName: "headsysop", password: PASSWORD, clientFamily: "other", now: new Date() })).resolves.toMatchObject({ uid: account!.uid });

    // Every later boot: the variables are still set, and nothing happens.
    const again = recorder();
    await expect(applyUnattendedOwner(db, { ...env, BBS_SYSOP_LOGIN: "someone-else" }, again, local)).resolves.toBe("skipped");
    expect(again.lines).toMatchObject([{ level: "info", msg: "unattended setup: this server already has an owner; BBS_SYSOP_LOGIN not applied" }]);
    expect(await db.select().from(localAccounts)).toHaveLength(1);
    expect(await adminRows()).toHaveLength(1);
  });

  it("NEVER promotes an account that already exists, even on an unclaimed server", async () => {
    await unclaim();
    const [before] = await db.select().from(localAccounts);
    const log = recorder();
    // The same login name, a different password in the file: it must not become the owner's.
    const env = { BBS_SYSOP_LOGIN: "headsysop", BBS_SYSOP_PASSWORD_FILE: secretFile("other", "a different long password\n") };
    await expect(applyUnattendedOwner(db, env, log, local)).resolves.toBe("skipped");
    expect(String(log.lines[0]!.fields.reason)).toMatch(/already exists and was NOT made owner/);
    expect(await adminRows()).toEqual([]);
    const [after] = await db.select().from(localAccounts);
    expect(after!.passwordHash).toBe(before!.passwordHash);
    expect(await db.select().from(localAccounts)).toHaveLength(1);
  });

  it("at boot: a server claimed by the variables prints no setup code; an unclaimed one prints exactly one", async () => {
    const claimedBoot = recorder();
    await prepareSelfHostedServer(db, { BBS_SYSOP_LOGIN: "second-sysop", BBS_SYSOP_PASSWORD_FILE: secretFile("pw2", PASSWORD) }, claimedBoot, local);
    expect(claimedBoot.lines.map((l) => l.msg)).toEqual([
      "unattended setup: sysop account created and made owner (BBS_SYSOP_LOGIN)",
      "this BBS has an owner; no setup code was made",
    ]);
    expect(await db.select().from(setupCode)).toEqual([]);

    await unclaim();
    const unclaimedBoot = recorder();
    // A broken variable does not stop the boot: it is reported, and the code is still printed.
    await prepareSelfHostedServer(db, { BBS_SYSOP_LOGIN: "x", BBS_SYSOP_PASSWORD_FILE: join(dir, "missing") }, unclaimedBoot, local);
    expect(unclaimedBoot.lines.map((l) => l.level)).toEqual(["warn", "info"]);
    expect(unclaimedBoot.lines[1]!.msg.startsWith(SETUP_CODE_LOG_PREFIX)).toBe(true);
    expect(await db.select().from(setupCode)).toHaveLength(1);
    // Each boot of an unclaimed server makes a NEW code; the previous one is replaced.
    const [first] = await db.select().from(setupCode);
    await prepareSelfHostedServer(db, {}, recorder(), local);
    const [second] = await db.select().from(setupCode);
    expect(second!.codeHash).not.toBe(first!.codeHash);
  });

  it("a database that cannot be reached is logged, not thrown", async () => {
    const dead = createDb("postgres://bbs:bbs@127.0.0.1:1/nowhere");
    const log = recorder();
    try {
      await prepareSelfHostedServer(dead, { BBS_SYSOP_LOGIN: "sysop", BBS_SYSOP_PASSWORD_FILE: secretFile("pw3", PASSWORD), BBS_NAME: "Nowhere" }, log, local);
      await finishSelfHostedBoot(dead, { BBS_FIRST_SEASON_NAME: "Nowhere" }, log);
    } finally {
      await dead.$client.end({ timeout: 1 });
    }
    expect(log.lines.map((l) => l.level)).toEqual(["error", "error", "error", "error"]);
    expect(log.lines[2]!.msg).toMatch(/^could not make a setup code/);
  });
});

describe("BBS_NAME", () => {
  const siteRows = () => db.select().from(gameConfig).where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "site")));

  it("is validated, saved once through the config write path, and never laid over saved settings", async () => {
    await expect(applyUnattendedSiteName(db, {}, recorder())).resolves.toBe("not-requested");
    const tooLong = recorder();
    await expect(applyUnattendedSiteName(db, { BBS_NAME: "x".repeat(61) }, tooLong)).resolves.toBe("skipped");
    expect(tooLong.lines).toMatchObject([{ level: "warn", msg: "unattended setup: BBS_NAME NOT applied" }]);
    expect(await siteRows()).toEqual([]);

    const log = recorder();
    await expect(applyUnattendedSiteName(db, { BBS_NAME: "  Rusty Nebula BBS " }, log)).resolves.toBe("applied");
    expect(await siteRows()).toMatchObject([{ version: 1, active: true, value: { name: "Rusty Nebula BBS" }, updatedBy: "env-setup" }]);
    await expect(firebaseCaller(null).site.info()).resolves.toMatchObject({ name: "Rusty Nebula BBS" });
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "config.set"));
    expect(audit.at(-1)).toMatchObject({ actorUserId: "env-setup", targetId: "global/site", after: { name: "Rusty Nebula BBS" } });

    // The variable is still set at the next boot, with another value even: the saved settings win.
    const again = recorder();
    await expect(applyUnattendedSiteName(db, { BBS_NAME: "Something Else" }, again)).resolves.toBe("skipped");
    expect(again.lines).toMatchObject([{ level: "info" }]);
    expect(await siteRows()).toHaveLength(1);
    await expect(firebaseCaller(null).site.info()).resolves.toMatchObject({ name: "Rusty Nebula BBS" });
  });
});

describe("BBS_FIRST_SEASON_*", () => {
  it("the size presets are the plan's, and a number of sectors is taken as it is", () => {
    expect(FIRST_SEASON_PRESETS).toEqual({
      small: { sectorCount: 1_000, maxPlayers: 50 },
      medium: { sectorCount: 5_000, maxPlayers: 250 },
      large: { sectorCount: 20_000, maxPlayers: 1_000 },
    });
    expect(parseFirstSeasonSize(undefined)).toEqual(FIRST_SEASON_PRESETS.small);
    expect(parseFirstSeasonSize(" Large ")).toEqual(FIRST_SEASON_PRESETS.large);
    expect(parseFirstSeasonSize("2000")).toEqual({ sectorCount: 2_000, maxPlayers: 100 });
    expect(parseFirstSeasonSize("20")).toEqual({ sectorCount: 20, maxPlayers: 10 });
    for (const bad of ["huge", "19", "65537", "1e3", "-5", "", "constructor"]) expect(parseFirstSeasonSize(bad)).toHaveProperty("problem");
    expect(firstSeasonId("The Long Dark — Season 1!")).toBe("the-long-dark-season-1");
    expect(firstSeasonId("★★")).toBe("season-1");
    expect(firstSeasonId("x".repeat(80))).toHaveLength(48);
  });

  it("a bad value is logged and skipped, and an interrupted earlier attempt is not built over", async () => {
    await expect(applyUnattendedFirstSeason(db, {}, recorder())).resolves.toBe("not-requested");
    const cases: Array<[NodeJS.ProcessEnv, RegExp]> = [
      [{ BBS_FIRST_SEASON_NAME: "ab" }, /3 to 64 characters/],
      [{ BBS_FIRST_SEASON_NAME: "Opening Season", BBS_FIRST_SEASON_SIZE: "huge" }, /small, medium, large/],
      [{ BBS_FIRST_SEASON_NAME: "Opening Season", BBS_FIRST_SEASON_DAYS: "0" }, /whole number from 1 to 365/],
      [{ BBS_FIRST_SEASON_NAME: "Opening Season", BBS_FIRST_SEASON_DAYS: "ninety" }, /whole number from 1 to 365/],
    ];
    for (const [env, reason] of cases) {
      const log = recorder();
      await expect(applyUnattendedFirstSeason(db, env, log)).resolves.toBe("skipped");
      expect(log.lines).toMatchObject([{ level: "warn", msg: "unattended setup: first season NOT created" }]);
      expect(String(log.lines[0]!.fields.reason)).toMatch(reason);
    }
    await db.insert(galaxies).values({ id: "opening-season", name: "Leftover", seed: "s", sectorCount: 60, status: "generating" });
    const leftover = recorder();
    await expect(applyUnattendedFirstSeason(db, { BBS_FIRST_SEASON_NAME: "Opening Season", BBS_FIRST_SEASON_SIZE: "60" }, leftover)).resolves.toBe("skipped");
    expect(String(leftover.lines[0]!.fields.reason)).toMatch(/left by an interrupted attempt/);
    await db.delete(galaxies).where(eq(galaxies.id, "opening-season"));
    expect(await db.select().from(seasons)).toEqual([]);
  });

  // ── 3. the "building" state ──
  it("a galaxy above the inline ceiling: `building`, then built by the self-hosted sweep with no three-minute wait", async () => {
    const log = recorder();
    // 5,001 sectors is one over INLINE_GENERATION_MAX_SECTORS: the request returns at once.
    await expect(applyUnattendedFirstSeason(db, { BBS_FIRST_SEASON_NAME: "The Big One", BBS_FIRST_SEASON_SIZE: "5001" }, log)).resolves.toBe("applied");
    expect(log.lines).toMatchObject([{ level: "info", fields: { seasonId: "the-big-one", deferred: true } }]);
    expect(await readSetupState(db)).toEqual({ claimed: false, hasSeason: false, building: true });
    await expect(firebaseCaller(null).setup.status()).resolves.toMatchObject({ hasSeason: false, building: true });
    // A season exists now (it is being built), so the variable does nothing more.
    await expect(applyUnattendedFirstSeason(db, { BBS_FIRST_SEASON_NAME: "Another" }, recorder())).resolves.toBe("skipped");

    // A galaxy that is `generating` with NO season waiting on it: an in-request build, or one that died.
    await db.insert(galaxies).values({ id: "in-request", name: "In Request", seed: "s", sectorCount: 60, status: "generating" });
    const marketFor = (g: string) => getMarketCatalog(db, g);

    // The hosted worker's sweep (no flag): it waits its three minutes, as it always has.
    const hosted = await resumeStuckGenerations(db, { marketFor });
    expect(hosted.resumed).toEqual([]);

    // The self-hosted worker's sweep: the deferred galaxy at once, the in-request one not at all.
    const selfHosted = await resumeStuckGenerations(db, { marketFor, deferredSkipsWait: true });
    expect(selfHosted.resumed).toEqual(["the-big-one"]);
    expect(await db.select({ status: seasons.status }).from(seasons).where(eq(seasons.id, "the-big-one"))).toEqual([{ status: "active" }]);
    expect((await db.select().from(sectors).where(eq(sectors.galaxyId, "the-big-one"))).length).toBe(5_001);
    expect((await db.select().from(sectors).where(eq(sectors.galaxyId, "in-request"))).length).toBe(0);
    expect(await readSetupState(db)).toEqual({ claimed: false, hasSeason: true, building: false });
    await db.delete(galaxies).where(eq(galaxies.id, "in-request"));
  });

  it("creates a small first season inside the call, with its length, once", async () => {
    // Start again from "no season at all".
    await db.delete(seasons);
    await db.delete(galaxies);
    const env = { BBS_FIRST_SEASON_NAME: "Opening Season", BBS_FIRST_SEASON_SIZE: "60", BBS_FIRST_SEASON_DAYS: "90" };
    const log = recorder();
    const before = Date.now();
    await finishSelfHostedBoot(db, env, log);
    expect(log.lines).toMatchObject([
      { level: "info", msg: "unattended setup: first season created and open (BBS_FIRST_SEASON_NAME)", fields: { seasonId: "opening-season", sectorCount: 60, maxPlayers: 10, durationDays: 90, deferred: false } },
    ]);
    const [season] = await db.select().from(seasons);
    expect(season).toMatchObject({ id: "opening-season", name: "Opening Season", status: "active", maxPlayers: 10, createdBy: "env-setup" });
    const days = (season!.endAt!.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
    expect(await readSetupState(db)).toMatchObject({ hasSeason: true, building: false });

    // Next boot, same variables: one season, still.
    const again = recorder();
    await finishSelfHostedBoot(db, env, again);
    expect(again.lines).toMatchObject([{ level: "info", msg: "unattended setup: a season already exists; BBS_FIRST_SEASON_NAME not applied" }]);
    expect(await db.select().from(seasons)).toHaveLength(1);
  });
});
