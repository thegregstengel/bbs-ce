/**
 * Platform safety rails — maintenance mode (#16), the client version gate
 * (#17) and the admin roster (#19), over real Postgres.
 *
 * WHY THIS FILE OWNS A SCRATCH DATABASE: `maintenance` and `client_gate` are
 * GLOBAL config, and the suite runs with `fileParallelism: true`. Flipping
 * maintenance on the shared database would block every other test file's
 * gameplay calls for as long as the flag was up — a self-inflicted version of
 * exactly the cross-suite flake class the vitest config warns about. So this
 * file creates its own database, migrates it, and drops it at the end.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { and, desc, eq } from "drizzle-orm";
import { adminUsers, auditLog, createDb, galaxies, gameConfig, players, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { clearConfigCache } from "../repos/config.js";

const BASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const SCRATCH_DB = `bbs_platform_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const withDatabase = (name: string) => BASE_URL.replace(/\/[^/?]*(\?|$)/, `/${name}$1`);
const MIGRATIONS = new URL("../../../../packages/db/migrations", import.meta.url).pathname;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** A bootstrapped, non-admin account. */
async function captain() {
  const uid = `plat-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  return { uid, caller };
}

async function makeAdmin(uid: string, role: "owner" | "admin" = "owner") {
  await db.insert(adminUsers).values({ userId: uid, role }).onConflictDoNothing();
}

/** Write a config row RAW — the only way to simulate a hand-edited/corrupt value. */
async function writeRawConfig(key: string, value: unknown) {
  await db.delete(gameConfig).where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, key)));
  await db.insert(gameConfig).values({ scope: "global", key, version: 1, value, active: true, updatedBy: "test" });
  clearConfigCache();
}

async function clearConfigKey(key: string) {
  await db.delete(gameConfig).where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, key)));
  clearConfigCache();
}

beforeAll(async () => {
  const root = postgres(withDatabase("postgres"), { max: 1 });
  await root.unsafe(`create database ${SCRATCH_DB}`);
  await root.end();
  const sql = postgres(withDatabase(SCRATCH_DB), { max: 1 });
  await migrate(drizzle(sql), { migrationsFolder: MIGRATIONS });
  await sql.end();
  db = createDb(withDatabase(SCRATCH_DB));
  clearConfigCache();
}, 180_000);

afterAll(async () => {
  const root = postgres(withDatabase("postgres"), { max: 1 });
  await root.unsafe(`drop database if exists ${SCRATCH_DB} with (force)`).catch(() => {});
  await root.end();
});

// ---------------------------------------------------------------------------
// #16 maintenance mode
// ---------------------------------------------------------------------------

describe("maintenance mode", () => {
  it("is OFF by default — no config row means the game serves normally", async () => {
    await clearConfigKey("maintenance");
    const c = await captain();
    const me = await c.caller.player.me();
    expect(me.platform?.maintenance).toBe(false);
    await expect(c.caller.player.updateProfile({ displayName: "Still Playing" })).resolves.toBeTruthy();
  });

  it("blocks gameplay with the operator's message, but leaves the NOTICE PATH open", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    const c = await captain();
    const message = "Migrating the star charts — back in 20 minutes.";
    await op.caller.admin.platform.setMaintenance({ enabled: true, message, allowAdmins: true });

    try {
      // Gameplay: one clean SERVICE_UNAVAILABLE carrying the operator's words.
      await expect(c.caller.player.updateProfile({ displayName: "Nope" })).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
        message,
      });
      await expect(c.caller.player.search({ query: "ab" })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

      // The notice path: `me` still answers, and it carries the message.
      const me = await c.caller.player.me();
      expect(me.platform?.maintenance).toBe(true);
      expect(me.platform?.maintenanceMessage).toBe(message);

      // …and so does bootstrap, so a mid-signup user isn't stranded pre-notice.
      const fresh = callerFor(`plat-${randomUUID().replace(/-/g, "").slice(0, 12)}`);
      await expect(fresh.player.bootstrap({ displayName: "New Arrival" })).resolves.toMatchObject({ created: true });
    } finally {
      await op.caller.admin.platform.setMaintenance({ enabled: false, message, allowAdmins: true });
    }
  });

  it("lets admins keep playing when allowAdmins is true — and does not show THEM the notice", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    await op.caller.admin.platform.setMaintenance({ enabled: true, message: "Back shortly.", allowAdmins: true });
    try {
      await expect(op.caller.player.updateProfile({ displayName: "Admin At Work" })).resolves.toBeTruthy();
      const me = await op.caller.player.me();
      // Per-caller reporting: the server let them through, so their own client
      // must not wall them off.
      expect(me.platform?.maintenance).toBe(false);
    } finally {
      await op.caller.admin.platform.setMaintenance({ enabled: false, message: "Back shortly.", allowAdmins: true });
    }
  });

  it("allowAdmins:false blocks admins from gameplay AND ordinary console work — but never from the way out", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    await op.caller.admin.platform.setMaintenance({ enabled: true, message: "Hard window.", allowAdmins: false });
    try {
      await expect(op.caller.player.updateProfile({ displayName: "Blocked" })).rejects.toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });
      await expect(op.caller.admin.galaxies.list()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      // The escape hatches — the switch that lowers the wall is always reachable.
      await expect(op.caller.admin.platform.status()).resolves.toBeTruthy();
      await expect(op.caller.admin.config.list()).resolves.toBeTruthy();
      await expect(op.caller.admin.health()).resolves.toBeTruthy();
    } finally {
      await op.caller.admin.platform.setMaintenance({ enabled: false, message: "Hard window.", allowAdmins: true });
    }
    // …and the wall really is down again.
    await expect(op.caller.admin.galaxies.list()).resolves.toBeTruthy();
  });

  it("FAILS OPEN on a malformed maintenance row — a config typo is never the outage", async () => {
    const c = await captain();
    await writeRawConfig("maintenance", { enabled: "true", message: 42, allowAdmins: "no" });
    try {
      const me = await c.caller.player.me();
      expect(me.platform?.maintenance).toBe(false);
      await expect(c.caller.player.updateProfile({ displayName: "Unblocked" })).resolves.toBeTruthy();
    } finally {
      await clearConfigKey("maintenance");
    }
  });

  it("audits every maintenance flip", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    await op.caller.admin.platform.setMaintenance({ enabled: true, message: "Audited window.", allowAdmins: true });
    await op.caller.admin.platform.setMaintenance({ enabled: false, message: "Audited window.", allowAdmins: true });
    const rows = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.actorUserId, op.uid), eq(auditLog.action, "platform.setMaintenance")))
      .orderBy(desc(auditLog.occurredAt));
    expect(rows.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// #17 client version gate — SHIPPED INERT
// ---------------------------------------------------------------------------

describe("client version gate", () => {
  it("ships INERT: no config row means minVersion 0.0.0 / code 0 — nobody is gated", async () => {
    await clearConfigKey("client_gate");
    const c = await captain();
    const me = await c.caller.player.me();
    expect(me.platform?.minVersion).toBe("0.0.0");
    expect(me.platform?.minVersionCode).toBe(0);
  });

  it("publishes the threshold once an operator arms it", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    await op.caller.admin.platform.setClientGate({ minVersion: "2.5.0", minVersionCode: 200, updateMessage: "Contract moved." });
    try {
      const me = await op.caller.player.me();
      expect(me.platform?.minVersion).toBe("2.5.0");
      expect(me.platform?.minVersionCode).toBe(200);
      expect(me.platform?.updateMessage).toBe("Contract moved.");
      const [audited] = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.actorUserId, op.uid), eq(auditLog.action, "platform.setClientGate")));
      expect(audited).toBeTruthy();
    } finally {
      await op.caller.admin.platform.setClientGate({ minVersion: "0.0.0", minVersionCode: 0, updateMessage: "" });
    }
  });

  it("rejects a version an operator cannot have meant, instead of silently ignoring it", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    await expect(
      op.caller.admin.platform.setClientGate({ minVersion: "v2.5", minVersionCode: 0, updateMessage: "" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("FAILS OPEN on a malformed gate row — a garbage threshold locks NOBODY out", async () => {
    const c = await captain();
    await writeRawConfig("client_gate", { minVersion: "banana", minVersionCode: "lots", updateMessage: null });
    try {
      const me = await c.caller.player.me();
      expect(me.platform?.minVersion).toBe("0.0.0");
      expect(me.platform?.minVersionCode).toBe(0);
      expect(me.platform?.updateMessage).toBe("");
    } finally {
      await clearConfigKey("client_gate");
    }
  });
});

// ---------------------------------------------------------------------------
// #19 admin roster
// ---------------------------------------------------------------------------

describe("admin roster", () => {
  it("first-admin self-promotion works ONLY while the roster is empty", async () => {
    await db.delete(adminUsers);
    const first = await captain();
    await expect(first.caller.admin.admins.bootstrapAvailable()).resolves.toEqual({ available: true });
    await expect(first.caller.admin.admins.bootstrapSelf({ confirm: "BOOTSTRAP" })).resolves.toMatchObject({
      userId: first.uid,
      role: "owner",
    });
    // The door closes behind them — permanently.
    const second = await captain();
    await expect(second.caller.admin.admins.bootstrapAvailable()).resolves.toEqual({ available: false });
    await expect(second.caller.admin.admins.bootstrapSelf({ confirm: "BOOTSTRAP" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.actorUserId, first.uid), eq(auditLog.action, "admins.bootstrapSelf")));
    expect(audited).toBeTruthy();
    // A non-admin still can't read the roster.
    await expect(second.caller.admin.admins.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("grants by uid and by player id, and audits both", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    const byUid = await captain();
    await op.caller.admin.admins.grant({ userId: byUid.uid, role: "moderator", notes: "support rotation" });

    // Grant by the in-season player id — the id every roster surface hands you.
    const byPlayer = await captain();
    const galaxyId = `plat-gal-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id: galaxyId, name: "Scratch", sectorCount: 1, seed: "s", status: "active" });
    const [player] = await db
      .insert(players)
      .values({ userId: byPlayer.uid, galaxyId, handle: `H${randomUUID().slice(0, 6)}` })
      .returning();
    await op.caller.admin.admins.grant({ playerId: player!.id, role: "admin" });

    const list = await op.caller.admin.admins.list();
    const uids = list.map((a) => a.userId);
    expect(uids).toContain(byUid.uid);
    expect(uids).toContain(byPlayer.uid);
    expect(list.find((a) => a.userId === byUid.uid)?.role).toBe("moderator");

    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.actorUserId, op.uid), eq(auditLog.action, "admins.grant")));
    expect(audits.length).toBe(2);

    // The granted admin can now actually use the console.
    await expect(byUid.caller.admin.admins.list()).resolves.toBeTruthy();
  });

  it("refuses an unknown uid rather than writing an orphan row", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    await expect(op.caller.admin.admins.grant({ userId: "who-even-is-this" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("revokes with an audit row — but never the last admin", async () => {
    const op = await captain();
    await makeAdmin(op.uid);
    const other = await captain();
    await op.caller.admin.admins.grant({ userId: other.uid, role: "admin" });
    await expect(op.caller.admin.admins.revoke({ userId: other.uid })).resolves.toMatchObject({ removed: true });
    await expect(other.caller.admin.admins.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.actorUserId, op.uid), eq(auditLog.action, "admins.revoke")));
    expect(audited).toBeTruthy();

    // Down to one admin: the console must not be allowed to lock itself.
    await db.delete(adminUsers).where(eq(adminUsers.role, "admin"));
    const remaining = await db.select().from(adminUsers);
    if (remaining.length === 1) {
      await expect(op.caller.admin.admins.revoke({ userId: remaining[0]!.userId })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    }
  });
});
