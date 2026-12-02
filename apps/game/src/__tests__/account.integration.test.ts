/**
 * Account deletion (Play Store compliance; cutover Phase 6 prereq) — the
 * typed-confirm rule, the scrub-pg-first/auth-delete-last failure order,
 * scrub idempotency, and what stays vs what goes.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  bans,
  corpMembers,
  corps,
  createDb,
  devices,
  galaxies,
  players,
  playerSessions,
  pushTokens,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
import {
  createCallerFactory,
  deleteAccountInput,
  DELETED_ACCOUNT_NAME,
  DELETE_CONFIRM_LITERAL,
  type RequestContext,
} from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

/** Records calls; rejects with `error` when set (firebase-admin shape: err.code). */
function authAdminStub(error?: { code?: string; message?: string }) {
  const deleted: string[] = [];
  return {
    deleted,
    deleteUser: async (uid: string) => {
      if (error) {
        const err = Object.assign(new Error(error.message ?? "auth boom"), { code: error.code });
        throw err;
      }
      deleted.push(uid);
    },
  };
}

function callerFor(uid: string, authAdmin?: RequestContext["authAdmin"]) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
    ...(authAdmin ? { authAdmin } : {}),
  });
}

async function accountWorld() {
  const id = `acct-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

/** Bootstrap an account with PII on every scrubbable field. */
async function accountWithPii(name?: string) {
  const uid = `acct-uid-${randomUUID().slice(0, 14)}`;
  const displayName = name ?? `Cpt ${randomUUID().replace(/-/g, "").slice(0, 7)}`;
  await callerFor(uid).player.bootstrap({ displayName });
  await db
    .update(users)
    .set({
      email: `${uid}@example.com`,
      fcmTokens: ["fcm-token-1"],
      notificationPrefs: { combat: false },
      pushSettings: { quietHours: { enabled: true, startHour: 22, endHour: 7, utcOffsetMinutes: -240 } },
      lastPlatform: "android",
      lastAppVersion: "9.9.9",
      lastIp: "203.0.113.7",
      lastGeoCity: "Portland",
      lastGeoRegion: "OR",
      lastGeoCountry: "US",
    })
    .where(eq(users.id, uid));
  return { uid, displayName };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "account-tests");
  await seedShipCatalog(db, "account-tests");
});

describe("the deleteAccount contract", () => {
  it("rejects empty and oversized confirm text at the schema", () => {
    expect(deleteAccountInput.safeParse({ confirmText: "" }).success).toBe(false);
    expect(deleteAccountInput.safeParse({ confirmText: "x".repeat(65) }).success).toBe(false);
    expect(deleteAccountInput.safeParse({ confirmText: "Zaphod" }).success).toBe(true);
    expect(deleteAccountInput.safeParse({}).success).toBe(false);
  });
});

describe("name-typed confirmation", () => {
  it("wrong text is BAD_REQUEST and nothing is touched", async () => {
    const { uid, displayName } = await accountWithPii();
    const stub = authAdminStub();
    await expect(callerFor(uid, stub).account.deleteAccount({ confirmText: `${displayName}!` })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    // The literal is NOT accepted while the account still has a display name.
    await expect(
      callerFor(uid, stub).account.deleteAccount({ confirmText: DELETE_CONFIRM_LITERAL })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const [row] = await db.select().from(users).where(eq(users.id, uid));
    expect(row!.email).toBe(`${uid}@example.com`);
    expect(stub.deleted).toEqual([]);
  });

  it("an account with no profile row confirms with the DELETE literal", async () => {
    const uid = `acct-uid-${randomUUID().slice(0, 14)}`; // never bootstrapped
    const stub = authAdminStub();
    await expect(callerFor(uid, stub).account.deleteAccount({ confirmText: "anything" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const out = await callerFor(uid, stub).account.deleteAccount({ confirmText: DELETE_CONFIRM_LITERAL });
    expect(out).toEqual({ deleted: true });
    expect(stub.deleted).toEqual([uid]);
  });
});

describe("deletion", () => {
  it("leaves the season, scrubs PII, keeps anonymized records, audits, then deletes auth", async () => {
    const w = await accountWorld();
    const { uid, displayName } = await accountWithPii();
    const caller = callerFor(uid, undefined);
    await caller.player.joinSeason({ seasonId: w.id });

    // Sprinkle every per-table concern: device + session, push token, admin
    // grant, and a ban that must SURVIVE (evasion integrity).
    const [device] = await db
      .insert(devices)
      .values({ userId: uid, deviceKey: "dev-key-1", platform: "android" })
      .returning();
    await db.insert(playerSessions).values({ userId: uid, deviceId: device!.id, platform: "android", ip: "203.0.113.7" });
    await db.insert(pushTokens).values({ userId: uid, token: "push-1", platform: "android" });
    await db.insert(adminUsers).values({ userId: uid, role: "viewer", createdBy: "test" });
    // The LAST console admin cannot be deleted (account-last-admin test), and
    // this database's roster may hold nobody else at this moment.
    const keeper = await accountWithPii();
    await db.insert(adminUsers).values({ userId: keeper.uid, role: "owner", createdBy: "test" });
    await db.insert(bans).values({ scope: "account", value: uid, reason: "test ban", createdBy: "test", revokedAt: new Date() });

    const stub = authAdminStub();
    const out = await callerFor(uid, stub).account.deleteAccount({ confirmText: displayName });
    expect(out).toEqual({ deleted: true });
    expect(stub.deleted).toEqual([uid]);

    // users row: kept, but a PII-free husk with lifetime stats intact.
    const [row] = await db.select().from(users).where(eq(users.id, uid));
    expect(row).toBeDefined();
    expect(row!.email).toBeNull();
    expect(row!.displayName).toBe(DELETED_ACCOUNT_NAME);
    expect(row!.fcmTokens).toEqual([]);
    expect(row!.notificationPrefs).toEqual({});
    expect(row!.pushSettings).toEqual({});
    expect(row!.lastSeenAt).toBeNull();
    expect(row!.lastPlatform).toBeNull();
    expect(row!.lastAppVersion).toBeNull();
    expect(row!.lastIp).toBeNull();
    expect(row!.lastGeoCity).toBeNull();
    expect(row!.lastGeoRegion).toBeNull();
    expect(row!.lastGeoCountry).toBeNull();
    expect(row!.lifetimeStats).toBeTruthy(); // season rollup landed before the scrub

    // Enrollment closed via the one leave path.
    const [player] = await db.select().from(players).where(eq(players.userId, uid));
    expect(player!.leftAt).not.toBeNull();

    // Deleted: telemetry, devices, push tokens, admin grant.
    expect(await db.select().from(playerSessions).where(eq(playerSessions.userId, uid))).toEqual([]);
    expect(await db.select().from(devices).where(eq(devices.userId, uid))).toEqual([]);
    expect(await db.select().from(pushTokens).where(eq(pushTokens.userId, uid))).toEqual([]);
    expect(await db.select().from(adminUsers).where(eq(adminUsers.userId, uid))).toEqual([]);

    // Kept: the ban row, keyed by uid.
    expect((await db.select().from(bans).where(and(eq(bans.scope, "account"), eq(bans.value, uid)))).length).toBe(1);

    // Audited, actor = the uid, no PII in the row.
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.actorUserId, uid), eq(auditLog.action, "account.delete")));
    expect(audits.length).toBe(1);
    expect(JSON.stringify(audits[0])).not.toContain("@example.com");
    expect(JSON.stringify(audits[0])).not.toContain(displayName);
  });

  it("a corp leader with other members must transfer leadership first", async () => {
    const w = await accountWorld();
    const leader = await accountWithPii();
    const member = await accountWithPii();
    const { player: leaderPlayer } = await callerFor(leader.uid).player.joinSeason({ seasonId: w.id });
    const { player: memberPlayer } = await callerFor(member.uid).player.joinSeason({ seasonId: w.id });
    const [corp] = await db
      .insert(corps)
      .values({ galaxyId: w.id, name: `Corp${randomUUID().slice(0, 8)}`, leaderPlayerId: leaderPlayer.id, foundedByPlayerId: leaderPlayer.id })
      .returning();
    await db.insert(corpMembers).values([
      { corpId: corp!.id, playerId: leaderPlayer.id, role: "leader" },
      { corpId: corp!.id, playerId: memberPlayer.id, role: "member" },
    ]);
    await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, leaderPlayer.id));
    await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, memberPlayer.id));

    const stub = authAdminStub();
    await expect(
      callerFor(leader.uid, stub).account.deleteAccount({ confirmText: leader.displayName })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Untouched: no auth delete, no scrub.
    expect(stub.deleted).toEqual([]);
    const [row] = await db.select().from(users).where(eq(users.id, leader.uid));
    expect(row!.email).toBe(`${leader.uid}@example.com`);
  });
});

describe("failure order and idempotency", () => {
  it("a failed auth delete leaves pg scrubbed and the retry (with DELETE or the refetched name) finishes", async () => {
    const { uid, displayName } = await accountWithPii();

    const failing = authAdminStub({ code: "auth/internal-error" });
    await expect(callerFor(uid, failing).account.deleteAccount({ confirmText: displayName })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });

    // pg is already scrubbed — that half is done and repeatable.
    const [row] = await db.select().from(users).where(eq(users.id, uid));
    expect(row!.email).toBeNull();
    expect(row!.displayName).toBe(DELETED_ACCOUNT_NAME);

    // The original name no longer confirms; the literal (and the refetched
    // placeholder name) do — retries never demand text the user can't know.
    const stub = authAdminStub();
    await expect(callerFor(uid, stub).account.deleteAccount({ confirmText: displayName })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const out = await callerFor(uid, stub).account.deleteAccount({ confirmText: DELETE_CONFIRM_LITERAL });
    expect(out).toEqual({ deleted: true });
    expect(stub.deleted).toEqual([uid]);

    // And a THIRD run (auth already gone → user-not-found) still succeeds.
    const notFound = authAdminStub({ code: "auth/user-not-found" });
    const again = await callerFor(uid, notFound).account.deleteAccount({ confirmText: DELETED_ACCOUNT_NAME });
    expect(again).toEqual({ deleted: true });
  });

  it("without an injected auth admin the pg scrub still happens but the call errors retryably", async () => {
    const { uid, displayName } = await accountWithPii();
    await expect(callerFor(uid).account.deleteAccount({ confirmText: displayName })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });
    const [row] = await db.select().from(users).where(eq(users.id, uid));
    expect(row!.email).toBeNull();
  });
});
