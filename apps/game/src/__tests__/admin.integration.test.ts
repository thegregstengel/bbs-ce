/**
 * Admin router (S1.8 backend) — gate, config editing w/ hot-reload +
 * audit, World Patches, inspection surfaces. Over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { adminUsers, auditLog, createDb, galaxies, landmarks, players, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_PROGRESSION_CONFIG } from "@bbs/domain";
import { createCallerFactory, type AdminRole } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { generateGalaxy } from "../repos/generation.js";
import { clearConfigCache, getMarketCatalog } from "../repos/config.js";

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
  const uid = `adm-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Adm ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "adm-tests");
  await seedShipCatalog(db, "adm-tests");
});

describe("the gate", () => {
  it("non-admins get FORBIDDEN on every admin surface", async () => {
    const uid = `adm-uid-${randomUUID().slice(0, 14)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `Nob ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await expect(caller.admin.config.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.health()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.admin.passes.patch({ galaxyId: "x", pass: "landmarks", version: "v1", params: {} })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("config editing", () => {
  it("set → version bump + audit row + instant cache propagation; history lists both versions", async () => {
    const a = await admin();
    const galaxyId = `adm-cfg-${randomUUID().slice(0, 8)}`;
    const scope = `galaxy:${galaxyId}`;

    clearConfigCache();
    await getMarketCatalog(db, galaxyId); // warm the cache with the global rows

    const result = await a.caller.admin.config.set({
      scope,
      key: "market_tuning",
      value: { ...DEFAULT_MARKET_CATALOG.tuning, portFeePct: 0.07 },
      changeNote: "console test edit",
    });
    expect(result.version).toBe(1);

    // Cache dropped synchronously by the mutation (NOTIFY covers other instances).
    const fresh = await getMarketCatalog(db, galaxyId);
    expect(fresh.tuning.portFeePct).toBe(0.07);

    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "config.set"), eq(auditLog.targetId, `${scope}/market_tuning`)))
      .orderBy(desc(auditLog.occurredAt))
      .limit(1);
    expect(auditRow).toMatchObject({ actorUserId: a.uid, targetKind: "game_config" });

    await a.caller.admin.config.set({ scope, key: "market_tuning", value: DEFAULT_MARKET_CATALOG.tuning });
    const history = await a.caller.admin.config.history({ scope, key: "market_tuning" });
    expect(history.map((h) => h.version)).toEqual([2, 1]);
  });

  it("REJECTS an invalid paste for a validated key before it can reach the DB", async () => {
    // Config loaders throw ConfigError on an invalid row, and that throw hits
    // every gameplay request needing the config — so an unvalidated paste is
    // an outage on a delayed fuse. The console must be where it fails.
    const a = await admin();
    const scope = `galaxy:adm-cfg-${randomUUID().slice(0, 8)}`;

    // Structurally broken: divisor 0 (levelForXp would divide by zero).
    await expect(
      a.caller.admin.config.set({
        scope,
        key: "progression",
        value: { ...DEFAULT_PROGRESSION_CONFIG, curve: { divisor: 0, maxLevel: 100 } },
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Mis-PACED: a cap no player could reach inside the season window. The
    // load path serves this shape (never 500 a live row); the console blocks it.
    await expect(
      a.caller.admin.config.set({
        scope,
        key: "progression",
        value: { ...DEFAULT_PROGRESSION_CONFIG, curve: { divisor: 1_000_000, maxLevel: 100 } },
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Not even an object.
    await expect(
      a.caller.admin.config.set({ scope, key: "progression", value: "not json at all" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Nothing landed: no active row, no version history.
    const history = await a.caller.admin.config.history({ scope, key: "progression" });
    expect(history).toEqual([]);

    // And a VALID paste for the same key still goes through.
    const ok = await a.caller.admin.config.set({ scope, key: "progression", value: DEFAULT_PROGRESSION_CONFIG });
    expect(ok.version).toBe(1);
  });
});

describe("season end-date editor", () => {
  async function seasonWorld(status: "active" | "ended" = "active", endAt: Date | null = null) {
    const id = `adm-ssn-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status, startAt: new Date(), endAt, createdBy: "test" });
    return { id };
  }

  it("setEndAt updates the row, audits before/after, and the galaxies list carries the new date", async () => {
    const a = await admin();
    const origEnd = new Date(Date.now() + 7 * 86_400_000);
    const w = await seasonWorld("active", origEnd);

    const newEnd = new Date(Date.now() + 30 * 86_400_000);
    const result = await a.caller.admin.seasons.setEndAt({ seasonId: w.id, endAt: newEnd.toISOString() });
    expect(result).toEqual({ ok: true, endAt: newEnd.toISOString() });

    const [row] = await db.select().from(seasons).where(eq(seasons.id, w.id)).limit(1);
    expect(row!.endAt!.getTime()).toBe(newEnd.getTime());

    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "season.setEndAt"), eq(auditLog.targetId, w.id)))
      .orderBy(desc(auditLog.occurredAt))
      .limit(1);
    expect(auditRow).toMatchObject({ actorUserId: a.uid, targetKind: "season" });
    expect(auditRow!.before).toMatchObject({ endAt: origEnd.toISOString() });
    expect(auditRow!.after).toMatchObject({ endAt: newEnd.toISOString() });

    // The console reads current dates off the galaxies list.
    const list = await a.caller.admin.galaxies.list();
    const mine = list.find((g) => g.id === w.id);
    expect(mine).toMatchObject({ seasonId: w.id, seasonStatus: "active", seasonEndAt: newEnd.toISOString() });
  });

  it("rejects past dates (BAD_REQUEST), non-active seasons (PRECONDITION_FAILED), unknown seasons (NOT_FOUND)", async () => {
    const a = await admin();
    const future = new Date(Date.now() + 86_400_000).toISOString();

    const active = await seasonWorld("active");
    await expect(
      a.caller.admin.seasons.setEndAt({ seasonId: active.id, endAt: new Date(Date.now() - 1000).toISOString() })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const ended = await seasonWorld("ended");
    await expect(a.caller.admin.seasons.setEndAt({ seasonId: ended.id, endAt: future })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    await expect(a.caller.admin.seasons.setEndAt({ seasonId: "adm-ssn-no-such", endAt: future })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("World Patches + inspection", () => {
  it("applies a pass to a live galaxy through the console surface, audited; inspect counts match", async () => {
    const a = await admin();
    const galaxyId = `adm-gal-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, {
      id: galaxyId,
      name: "Console World",
      seed: "console-seed",
      sectorCount: 60,
      market: DEFAULT_MARKET_CATALOG,
      params: { landmarks: { count: 0 } },
    });

    const catalog = await a.caller.admin.passes.catalog();
    expect(catalog.map((c) => c.pass)).toContain("landmarks");

    const patched = await a.caller.admin.passes.patch({ galaxyId, pass: "landmarks", version: "v1", params: { count: 2 } });
    expect(patched.rowCounts.landmarks).toBe(2);
    expect(await db.select().from(landmarks).where(eq(landmarks.galaxyId, galaxyId))).toHaveLength(2);

    const ledger = await a.caller.admin.passes.ledger({ galaxyId });
    expect(ledger).toHaveLength(8); // 7 standard + the patch
    expect(ledger[ledger.length - 1]).toMatchObject({ pass: "landmarks", appliedBy: a.uid });

    const inspection = await a.caller.admin.galaxies.inspect({ galaxyId });
    expect(inspection.sectors).toBe(60);
    expect(inspection.ports).toBeGreaterThan(0);

    const audits = await a.caller.admin.audit.list({ action: "worldpatch.apply", limit: 5 });
    expect(audits[0]).toMatchObject({ actorUserId: a.uid, targetId: galaxyId });

    const health = await a.caller.admin.health();
    expect(health.activeGalaxies).toBeGreaterThanOrEqual(1);

    // Console doc §5: the live tail and player lookup surfaces answer.
    const tail = await a.caller.admin.events.recent({ limit: 10 });
    expect(Array.isArray(tail)).toBe(true);
    const found = await a.caller.admin.players.find({ query: "zz-no-such-captain" });
    expect(found).toEqual([]);
  });
});

describe("the PvP switch (admin.galaxies.setPvpEnabled)", () => {
  /** A PvP-legal sector 0 and two enrolled captains standing in it. */
  async function pvpWorld() {
    const id = `adm-pvp-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: `PvP ${id}`, status: "active", sectorCount: 1, seed: "s" });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
    await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const });
    const enroll = async () => {
      const uid = `adm-pvp-uid-${randomUUID().slice(0, 12)}`;
      const caller = callerFor(uid);
      await caller.player.bootstrap({ displayName: `Pvp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
      const { player } = await caller.player.joinSeason({ seasonId: id });
      await db.update(players).set({ sectorNumber: 0, pvpImmuneUntil: null }).where(eq(players.id, player.id));
      return { caller, playerId: player.id };
    };
    return { id, attacker: await enroll(), target: await enroll() };
  }

  async function withRole(role: AdminRole) {
    const uid = `adm-pvp-${role}-${randomUUID().slice(0, 8)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `Rol ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await db.insert(adminUsers).values({ userId: uid, role, createdBy: "test" });
    return { uid, caller };
  }

  const pvpAudits = (galaxyId: string) =>
    db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "galaxy.setPvpEnabled"), eq(auditLog.targetId, galaxyId)))
      .orderBy(auditLog.occurredAt);

  it("needs the admin role: viewer and moderator are refused and nothing changes", async () => {
    const w = await pvpWorld();
    for (const role of ["viewer", "moderator"] as const) {
      const { caller } = await withRole(role);
      await expect(caller.admin.galaxies.setPvpEnabled({ galaxyId: w.id, enabled: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
      // Reads stay open to every console role.
      await expect(caller.admin.galaxies.inspect({ galaxyId: w.id })).resolves.toMatchObject({ pvpEnabled: true });
    }
    const [row] = await db.select({ pvpEnabled: galaxies.pvpEnabled }).from(galaxies).where(eq(galaxies.id, w.id));
    expect(row!.pvpEnabled).toBe(true);
    expect(await pvpAudits(w.id)).toHaveLength(0);
  });

  it("flips the stored value, audits before/after, is a clear no-op when unchanged, and 404s an unknown galaxy", async () => {
    const w = await pvpWorld();
    const op = await withRole("admin");

    const off = await op.caller.admin.galaxies.setPvpEnabled({ galaxyId: w.id, enabled: false, reason: "event weekend" });
    expect(off).toEqual({ ok: true, changed: true, before: true, after: false });
    const [row] = await db.select({ pvpEnabled: galaxies.pvpEnabled }).from(galaxies).where(eq(galaxies.id, w.id));
    expect(row!.pvpEnabled).toBe(false);
    await expect(op.caller.admin.galaxies.inspect({ galaxyId: w.id })).resolves.toMatchObject({ pvpEnabled: false });

    // Asking again for the value already stored: answered, not written, not audited.
    const again = await op.caller.admin.galaxies.setPvpEnabled({ galaxyId: w.id, enabled: false });
    expect(again).toEqual({ ok: true, changed: false, before: false, after: false });

    const on = await op.caller.admin.galaxies.setPvpEnabled({ galaxyId: w.id, enabled: true });
    expect(on).toEqual({ ok: true, changed: true, before: false, after: true });

    const audits = await pvpAudits(w.id);
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      actorUserId: op.uid,
      targetKind: "galaxy",
      before: { name: `PvP ${w.id}`, pvpEnabled: true },
      after: { name: `PvP ${w.id}`, pvpEnabled: false, reason: "event weekend" },
    });
    expect(audits[1]).toMatchObject({ before: { pvpEnabled: false }, after: { pvpEnabled: true } });

    await expect(op.caller.admin.galaxies.setPvpEnabled({ galaxyId: "no-such-galaxy", enabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("a PvP attack is refused after switching off and allowed again after switching on", async () => {
    const w = await pvpWorld();
    const op = await withRole("admin");

    await op.caller.admin.galaxies.setPvpEnabled({ galaxyId: w.id, enabled: false });
    await expect(w.attacker.caller.combat.initiate({ targetPlayerId: w.target.playerId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("PvP is disabled"),
    });
    await expect(w.attacker.caller.season.list()).resolves.toContainEqual(expect.objectContaining({ id: w.id, pvpEnabled: false }));

    await op.caller.admin.galaxies.setPvpEnabled({ galaxyId: w.id, enabled: true });
    // The same call now passes every gate and the fight resolves.
    await expect(w.attacker.caller.combat.initiate({ targetPlayerId: w.target.playerId })).resolves.toBeTruthy();
    await expect(w.attacker.caller.season.list()).resolves.toContainEqual(expect.objectContaining({ id: w.id, pvpEnabled: true }));
  });

  it("season.create can open a galaxy with PvP off; omitting the field keeps the default (on)", async () => {
    const op = await withRole("admin");
    const mk = async (pvpEnabled?: boolean) => {
      const id = `adm-pvpc-${randomUUID().slice(0, 8)}`;
      await op.caller.season.create({ id, name: id, seed: id, sectorCount: 20, maxPlayers: 10, ...(pvpEnabled === undefined ? {} : { pvpEnabled }) });
      const [row] = await db.select({ pvpEnabled: galaxies.pvpEnabled }).from(galaxies).where(eq(galaxies.id, id));
      return row!.pvpEnabled;
    };
    expect(await mk(false)).toBe(false);
    expect(await mk()).toBe(true);
  });
});
