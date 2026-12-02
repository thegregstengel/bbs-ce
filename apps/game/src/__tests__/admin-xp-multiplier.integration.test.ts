/**
 * #334 — THE season XP dial from the console. admin.galaxies.setXpMultiplier
 * writes galaxies.config.xpMultiplier (admin tier, name-typed confirm,
 * range-checked, audited) and the very next XP award pays at the new rate —
 * plus the pg_notify path drops OTHER processes' caches without a redeploy.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  createDb,
  galaxies,
  players,
  sectorLinks,
  sectors,
  seasons,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { createCallerFactory, type AdminRole } from "@bbs/contracts";
import { getXpMultiplier, startConfigListener } from "@bbs/jobs";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function roster(role: AdminRole) {
  const uid = `xpm-${role}-${randomUUID().slice(0, 10)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Xpm ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  await db.insert(adminUsers).values({ userId: uid, role, createdBy: "test" });
  return { uid, caller };
}

/** A 3-sector line (0↔1↔2), no ports/planets: each first entry = 10 base exploration XP. */
async function world(config: Record<string, unknown> = {}) {
  const id = `xpm-test-${randomUUID().slice(0, 8)}`;
  const name = `XP Dial ${id.slice(-8)}`;
  await db
    .insert(galaxies)
    .values({ id, name, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 }, ...config } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([0, 1, 2].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
    { galaxyId: id, fromSector: 1, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 1 },
  ]);
  return { id, name };
}

async function enroll(galaxyId: string) {
  const uid = `xpm-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Xpp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000 }).where(eq(players.id, player.id));
  return { caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "xpm-tests");
  await seedShipCatalog(db, "xpm-tests");
  await seedProgressionConfig(db, "xpm-tests");
});

describe("admin.galaxies.setXpMultiplier", () => {
  it("updates the dial, audits before/after, keeps sibling config keys, and the next award pays the new rate", async () => {
    const w = await world();
    const { uid, caller } = await roster("admin");
    const p = await enroll(w.id);

    // Default (key absent) = 1×; viewers see it via inspect.
    const viewer = await roster("viewer");
    await expect(viewer.caller.admin.galaxies.inspect({ galaxyId: w.id })).resolves.toMatchObject({ xpMultiplier: 1, name: w.name });

    const first = await p.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(first.exploration.xpAwarded).toBe(10); // warms the 60s TTL cache at 1×

    const res = await caller.admin.galaxies.setXpMultiplier({ galaxyId: w.id, value: 2.5, confirmName: w.name, reason: "slow week" });
    expect(res).toEqual({ ok: true, before: 1, after: 2.5 });

    const [row] = await db.select({ config: galaxies.config }).from(galaxies).where(eq(galaxies.id, w.id));
    expect(row!.config).toMatchObject({ xpMultiplier: 2.5, combat: { npcEncounterRate: 0 } });
    await expect(caller.admin.galaxies.inspect({ galaxyId: w.id })).resolves.toMatchObject({ xpMultiplier: 2.5 });

    // No TTL wait, no redeploy: the award right after the write uses 2.5×.
    const second = await p.caller.nav.move({ fromSector: 1, toSector: 2 });
    expect(second.exploration.xpAwarded).toBe(25); // floor(10 × 2.5)

    const [audit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "galaxy.setXpMultiplier"), eq(auditLog.targetId, w.id)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(audit).toMatchObject({
      actorUserId: uid,
      targetKind: "galaxy",
      before: { name: w.name, xpMultiplier: null },
      after: { name: w.name, xpMultiplier: 2.5, reason: "slow week" },
    });

    // A second turn records the stored previous value.
    await expect(caller.admin.galaxies.setXpMultiplier({ galaxyId: w.id, value: 0.75, confirmName: w.name })).resolves.toEqual({
      ok: true,
      before: 2.5,
      after: 0.75,
    });
  });

  it("enforces role, confirm, and range", async () => {
    const w = await world({ xpMultiplier: 1.5 });
    const viewer = await roster("viewer");
    const moderator = await roster("moderator");
    const admin = await roster("admin");
    const owner = await roster("owner");
    const ok = { galaxyId: w.id, value: 2, confirmName: w.name };

    await expect(viewer.caller.admin.galaxies.setXpMultiplier(ok)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(moderator.caller.admin.galaxies.setXpMultiplier(ok)).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(admin.caller.admin.galaxies.setXpMultiplier({ ...ok, confirmName: w.id })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    for (const value of [0.24, 4.01, 0, -1, 1.234, Number.NaN]) {
      await expect(admin.caller.admin.galaxies.setXpMultiplier({ ...ok, value })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(admin.caller.admin.galaxies.setXpMultiplier({ ...ok, galaxyId: "no-such-galaxy" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // Nothing above wrote: still the seeded 1.5.
    const [row] = await db.select({ config: galaxies.config }).from(galaxies).where(eq(galaxies.id, w.id));
    expect((row!.config as { xpMultiplier: number }).xpMultiplier).toBe(1.5);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.action, "galaxy.setXpMultiplier"), eq(auditLog.targetId, w.id)));
    expect(audits).toHaveLength(0);

    // Bounds are inclusive; owner outranks admin.
    await expect(admin.caller.admin.galaxies.setXpMultiplier({ ...ok, value: 0.25 })).resolves.toMatchObject({ after: 0.25 });
    await expect(owner.caller.admin.galaxies.setXpMultiplier({ ...ok, value: 4 })).resolves.toMatchObject({ before: 0.25, after: 4 });
  });

  it("broadcasts on bbs_config so OTHER processes drop their cached dial", async () => {
    const w = await world({ xpMultiplier: 1 });
    const admin = await roster("admin");
    expect(await getXpMultiplier(db, w.id)).toBe(1);

    const reloads: Array<{ scope: string; key: string }> = [];
    const stop = startConfigListener(DATABASE_URL, { onReload: (c) => reloads.push(c) });
    await new Promise((resolve) => setTimeout(resolve, 300)); // LISTEN attach
    await admin.caller.admin.galaxies.setXpMultiplier({ galaxyId: w.id, value: 3, confirmName: w.name });
    await new Promise((resolve) => setTimeout(resolve, 700)); // notify latency
    await stop();

    expect(reloads).toContainEqual(expect.objectContaining({ scope: `galaxy:${w.id}`, key: "xpMultiplier" }));
    expect(await getXpMultiplier(db, w.id)).toBe(3);
  });
});
