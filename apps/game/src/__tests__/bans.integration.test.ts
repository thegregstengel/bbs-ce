/**
 * admin.bans — the operator's enforcement surface, end to end.
 *
 * The point of the feature is that ONE write does three things: the row lands
 * (audited), the API refuses the account's next call (playerProcedure's ban
 * check), and the table trigger NOTIFYs `bbs_revocations` so live WS streams
 * die on every instance. This suite asserts all three, plus the lifting path.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  bans,
  createDb,
  galaxies,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { eventBus, startEventBus, type Revocation } from "../live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function admin() {
  const uid = `ban-adm-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Adm ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller };
}

async function banWorld() {
  const id = `ban-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

/** A bootstrapped, enrolled captain — the thing an operator actually bans. */
async function captain(galaxyId: string) {
  const uid = `ban-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  const handle = `Ban${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  await caller.player.bootstrap({ displayName: handle });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id, handle: player.handle };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ban-tests");
  await seedShipCatalog(db, "ban-tests");
});

describe("the gate", () => {
  it("non-admins get FORBIDDEN on every bans surface", async () => {
    const w = await banWorld();
    const nobody = await captain(w.id);
    await expect(nobody.caller.admin.bans.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      nobody.caller.admin.bans.ban({ playerId: nobody.playerId, reason: "self-serve tyranny", confirmName: nobody.handle })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(nobody.caller.admin.bans.revoke({ banId: randomUUID() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The attempt wrote nothing.
    expect(await db.select().from(bans).where(eq(bans.value, nobody.uid))).toHaveLength(0);
  });
});

describe("ban → refuse → revoke", () => {
  it("a timed ban writes the row + audit, refuses the account, and revoke restores access", async () => {
    const a = await admin();
    const w = await banWorld();
    const target = await captain(w.id);

    // Access before the ban.
    expect(await target.caller.player.me()).toMatchObject({ enrollment: expect.anything() });

    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const result = await a.caller.admin.bans.ban({
      playerId: target.playerId,
      reason: "exploiting the port stock rollover",
      notes: "ticket #42",
      expiresAt,
    });
    expect(result).toMatchObject({ scope: "account", value: target.uid, expiresAt });

    const [row] = await db.select().from(bans).where(eq(bans.id, result.banId));
    expect(row).toMatchObject({ scope: "account", value: target.uid, createdBy: a.uid, revokedAt: null });
    expect(row!.reason).toBe("exploiting the port stock rollover");

    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "ban.create"), eq(auditLog.targetId, target.uid)))
      .orderBy(desc(auditLog.occurredAt))
      .limit(1);
    expect(auditRow).toMatchObject({ actorUserId: a.uid, targetKind: "user" });
    expect(auditRow!.after).toMatchObject({ banId: result.banId, handle: target.handle, permanent: false });

    // THE point: the read path refuses the very next call.
    await expect(target.caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(target.caller.nav.sector()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // It shows up as active, and once lifted it does not.
    const active = await a.caller.admin.bans.list({ status: "active", value: target.uid });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: result.banId, active: true, displayName: target.handle });

    await expect(a.caller.admin.bans.revoke({ banId: result.banId, note: "appeal upheld" })).resolves.toEqual({ revoked: true });
    expect(await a.caller.admin.bans.list({ status: "active", value: target.uid })).toHaveLength(0);
    expect(await a.caller.admin.bans.list({ status: "inactive", value: target.uid })).toHaveLength(1);

    const [revokedRow] = await db.select().from(bans).where(eq(bans.id, result.banId));
    expect(revokedRow!.revokedBy).toBe(a.uid);
    expect(revokedRow!.revokedAt).toBeTruthy();

    const [revokeAudit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "ban.revoke"), eq(auditLog.targetId, target.uid)))
      .orderBy(desc(auditLog.occurredAt))
      .limit(1);
    expect(revokeAudit).toMatchObject({ actorUserId: a.uid, targetKind: "user" });

    // Access is back.
    expect(await target.caller.player.me()).toMatchObject({ enrollment: expect.anything() });
  });

  it("an expired ban blocks nothing (the read path's own clock)", async () => {
    const a = await admin();
    const w = await banWorld();
    const target = await captain(w.id);

    // Written straight to the table: the procedure refuses to write a ban that
    // is already over (BAD_REQUEST), so an expired row can only arrive by time.
    await expect(
      a.caller.admin.bans.ban({ playerId: target.playerId, reason: "too late", expiresAt: new Date(Date.now() - 1000).toISOString() })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await db.insert(bans).values({
      scope: "account",
      value: target.uid,
      reason: "yesterday's sin",
      createdBy: a.uid,
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect(await target.caller.player.me()).toMatchObject({ enrollment: expect.anything() });
    expect(await a.caller.admin.bans.list({ status: "active", value: target.uid })).toHaveLength(0);
    expect(await a.caller.admin.bans.list({ status: "inactive", value: target.uid })).toHaveLength(1);
  });
});

describe("permanent bans are name-confirmed (S1.8 destructive-op doctrine)", () => {
  it("refuses without the typed name, writes with it, and refuses a second live ban", async () => {
    const a = await admin();
    const w = await banWorld();
    const target = await captain(w.id);

    await expect(a.caller.admin.bans.ban({ playerId: target.playerId, reason: "cheating" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(
      a.caller.admin.bans.ban({ playerId: target.playerId, reason: "cheating", confirmName: "not the handle" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.select().from(bans).where(eq(bans.value, target.uid))).toHaveLength(0);

    const result = await a.caller.admin.bans.ban({
      playerId: target.playerId,
      reason: "cheating",
      confirmName: target.handle,
    });
    expect(result.expiresAt).toBeNull();
    await expect(target.caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // One live ban per target — a second would make revoke whack-a-mole.
    await expect(
      a.caller.admin.bans.ban({ playerId: target.playerId, reason: "again", confirmName: target.handle })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(a.caller.admin.bans.revoke({ banId: result.banId })).resolves.toEqual({ revoked: true });
    await expect(a.caller.admin.bans.revoke({ banId: result.banId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("guards the obvious footguns: unknown player/account, self-ban, unknown ban", async () => {
    const a = await admin();
    await expect(a.caller.admin.bans.ban({ playerId: randomUUID(), reason: "ghost", confirmName: "x" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(a.caller.admin.bans.ban({ userId: "no-such-uid", reason: "ghost", confirmName: "x" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(a.caller.admin.bans.ban({ userId: a.uid, reason: "oops", confirmName: "x" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(a.caller.admin.bans.revoke({ banId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("machine scopes", () => {
  it("an ip ban takes a CIDR value and lists under its own scope", async () => {
    const a = await admin();
    const cidr = `198.51.100.${Math.floor(Math.random() * 250)}/32`;
    const result = await a.caller.admin.bans.ban({
      scope: "ip",
      value: cidr,
      reason: "ban-evasion source",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const rows = await a.caller.admin.bans.list({ status: "active", scope: "ip", value: cidr });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: result.banId, scope: "ip", value: cidr, displayName: null });

    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "ban.create"), eq(auditLog.targetId, cidr)))
      .limit(1);
    expect(auditRow).toMatchObject({ actorUserId: a.uid, targetKind: "ban" });
  });
});

/**
 * The live half: admin.bans.ban does NOT notify by hand — the table trigger
 * (migration 0044) does, which is what makes a psql-written ban work too.
 * This asserts the console's write lands on `bbs_revocations` all the same.
 */
describe("ban → trigger → pg_notify", () => {
  it("publishes the banned uid on the revocations channel (and stays quiet on revoke)", async () => {
    const a = await admin();
    const w = await banWorld();
    const target = await captain(w.id);
    const stop = startEventBus(DATABASE_URL);
    const seen: string[] = [];
    const onRevoke = (raw: unknown) => {
      const uid = (raw as Revocation)?.uid;
      if (uid) seen.push(uid);
    };
    eventBus.on("revoke", onRevoke);
    try {
      await new Promise((r) => setTimeout(r, 300)); // LISTEN attaches asynchronously

      const result = await a.caller.admin.bans.ban({
        playerId: target.playerId,
        reason: "notify round trip",
        confirmName: target.handle,
      });
      const arrival = new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const poll = setInterval(() => {
          if (seen.includes(target.uid)) {
            clearInterval(poll);
            resolve();
          } else if (Date.now() - started > 5_000) {
            clearInterval(poll);
            reject(new Error("no revocation within 5s"));
          }
        }, 50);
      });
      await expect(arrival).resolves.toBeUndefined();

      // Lifting a ban revokes nothing — the trigger must not fire again.
      const before = seen.filter((u) => u === target.uid).length;
      await a.caller.admin.bans.revoke({ banId: result.banId });
      await new Promise((r) => setTimeout(r, 700));
      expect(seen.filter((u) => u === target.uid).length).toBe(before);
    } finally {
      eventBus.off("revoke", onRevoke);
      await stop();
    }
  }, 30_000);

  it("end to end: banning a captain mid-stream cuts their live subscription", async () => {
    const a = await admin();
    const w = await banWorld();
    const target = await captain(w.id);
    const stop = startEventBus(DATABASE_URL);
    try {
      await new Promise((r) => setTimeout(r, 300)); // LISTEN attaches asynchronously
      const stream = await target.caller.live.events();
      const consumed = (async () => {
        for await (const _event of stream) {
          /* drain until the ban cuts us off */
        }
      })();
      await new Promise((r) => setTimeout(r, 500)); // let the generator arm its kill switch

      await a.caller.admin.bans.ban({ playerId: target.playerId, reason: "live cut", confirmName: target.handle });

      await expect(
        Promise.race([
          consumed,
          new Promise((_r, reject) => setTimeout(() => reject(new Error("stream survived the ban for 5s")), 5_000)),
        ])
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      // …and the HTTP surface is closed too.
      await expect(target.caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await stop();
    }
  }, 30_000);
});

describe("bulk account bans (cohort enforcement)", () => {
  it("bans the good rows, skips-and-reports the bad, one audit row; count-confirms permanence", async () => {
    const a = await admin();
    const w = await banWorld();
    const c1 = await captain(w.id);
    const c2 = await captain(w.id);
    const preBanned = await captain(w.id);
    await a.caller.admin.bans.ban({
      playerId: preBanned.playerId,
      reason: "already gone",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const userIds = [c1.uid, c2.uid, preBanned.uid, "uid-that-never-signed-in", a.uid];

    // Permanent without the count-typed confirm refuses (and de-dupes first:
    // the count named in the error is the count that would be banned).
    await expect(
      a.caller.admin.bans.banBulk({ userIds, reason: "bot cohort" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const result = await a.caller.admin.bans.banBulk({
      userIds,
      reason: "bot cohort — name.number@gmail sweep",
      confirmCount: 5,
    });
    expect(result.banned.map((b) => b.value).sort()).toEqual([c1.uid, c2.uid].sort());
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { value: preBanned.uid, reason: "already_banned" },
        { value: "uid-that-never-signed-in", reason: "unknown_account" },
        { value: a.uid, reason: "self" },
      ])
    );

    // Enforcement is the same act as the single path.
    await expect(c1.caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(c2.caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // ONE audit row carries the whole batch, skips included.
    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "ban.createBulk"), eq(auditLog.actorUserId, a.uid)))
      .orderBy(desc(auditLog.occurredAt))
      .limit(1);
    expect(auditRow!.after).toMatchObject({ permanent: true, reason: "bot cohort — name.number@gmail sweep" });
    expect((auditRow!.after as { banned: unknown[] }).banned).toHaveLength(2);
    expect((auditRow!.after as { skipped: unknown[] }).skipped).toHaveLength(3);
  });

  it("a TIMED batch needs no confirm and lapses like any timed ban", async () => {
    const a = await admin();
    const w = await banWorld();
    const c = await captain(w.id);
    const result = await a.caller.admin.bans.banBulk({
      userIds: [c.uid],
      reason: "cool-down",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(result.banned).toHaveLength(1);
    expect(result.skipped).toHaveLength(0);
    await expect(c.caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Backdate the expiry — access returns on the read path's own clock.
    await db.update(bans).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(bans.id, result.banned[0]!.banId));
    expect(await c.caller.player.me()).toMatchObject({ enrollment: expect.anything() });
  });
});
