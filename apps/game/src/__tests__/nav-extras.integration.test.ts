/** Nav extras — beacons, captain's notes, landmark payouts + jump gates. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  landmarks,
  navBeacons,
  outboxEvents,
  players,
  seasons,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { interactLandmark } from "../repos/navExtras.js";
import { createCallerFactory } from "@bbs/contracts";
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

async function extrasWorld() {
  const id = `nvx-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 10, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    Array.from({ length: 10 }, (_, n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
  );
  const { sectorLinks } = await import("@bbs/db");
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const [ruins] = await db
    .insert(landmarks)
    .values({ galaxyId: id, sectorNumber: 0, landmarkType: "crystal_garden", name: "Test Garden", unique: true, lootBudget: 8_000 })
    .returning();
  return { id, ruins: ruins! };
}

async function enroll(galaxyId: string) {
  const uid = `nvx-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Nvx ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  // v1 buy-then-carry: beacon deploys consume inventory — stock the hold.
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 50_000, inventory: { nav_beacon: 3 } })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "nvx-tests");
  await seedShipCatalog(db, "nvx-tests");
  await seedProgressionConfig(db, "nvx-tests");
});

describe("beacons + notes", () => {
  it("beacons consume a Navigation Beacon item (no credit charge), one per player per sector, recalled free by the owner", async () => {
    const w = await extrasWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);

    const dropped = await a.caller.navExtras.deployBeacon({ message: "Good organics two hops east" });
    expect(dropped.player.credits).toBe(50_000); // deploying charges NOTHING
    expect(dropped.remaining).toBe(2); // one beacon consumed from inventory
    await expect(a.caller.navExtras.deployBeacon({ message: "another" })).rejects.toMatchObject({ code: "CONFLICT" });

    // A stranger elsewhere in the galaxy can't reach it (v2.0.13: the foreign
    // path exists now, but it requires standing under the beacon).
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, b.playerId));
    await expect(b.caller.navExtras.removeBeacon({ beaconId: dropped.beaconId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("beacon's sector"),
    });

    // Owner recall stays FREE — no turn, no feed story — and the beacon
    // returns to the hold (the UI promises exactly this).
    const recalled = await a.caller.navExtras.removeBeacon({ beaconId: dropped.beaconId });
    expect(recalled.destroyed).toBe(false);
    expect(recalled.player.turns).toBe(250);
    const [afterRecall] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((afterRecall!.inventory as Record<string, number>).nav_beacon).toBe(3);
    expect(await db.select().from(navBeacons).where(eq(navBeacons.playerId, a.playerId))).toEqual([]);
    const stories = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "BeaconDestroyed")));
    expect(stories).toHaveLength(0);

    // Empty hold: the deploy refuses with the Supply-shop pointer.
    await db.update(players).set({ inventory: {} }).where(eq(players.id, a.playerId));
    await expect(a.caller.navExtras.deployBeacon({ message: "one more" })).rejects.toMatchObject({
      message: expect.stringContaining("Supply shop"),
    });
  });

  it("recalling your last beacon round-trips the inventory: 1 → deploy → 0 → recall → 1", async () => {
    const w = await extrasWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ inventory: { nav_beacon: 1 } }).where(eq(players.id, a.playerId));

    const dropped = await a.caller.navExtras.deployBeacon({ message: "last one out" });
    expect(dropped.remaining).toBe(0);
    const [afterDeploy] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((afterDeploy!.inventory as Record<string, number>).nav_beacon).toBe(0);

    const recalled = await a.caller.navExtras.removeBeacon({ beaconId: dropped.beaconId });
    expect(recalled.destroyed).toBe(false);
    const [afterRecall] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((afterRecall!.inventory as Record<string, number>).nav_beacon).toBe(1);
    expect(await db.select().from(navBeacons).where(eq(navBeacons.id, dropped.beaconId))).toEqual([]);
  });

  // v1 navRemoveBeaconV1 allowed this; v2 shipped only the owner half, so the
  // client's "💥 Destroy" button was a guaranteed NO_BEACON error (gap #7).
  it("a co-located captain can shoot out a FOREIGN beacon: 1 turn, gone, public feed story", async () => {
    const w = await extrasWorld();
    const owner = await enroll(w.id);
    const raider = await enroll(w.id);

    const dropped = await owner.caller.navExtras.deployBeacon({ message: "my patch" });
    const [before] = await db.select().from(players).where(eq(players.id, raider.playerId));

    const res = await raider.caller.navExtras.removeBeacon({ beaconId: dropped.beaconId });
    expect(res.destroyed).toBe(true);
    expect(res.sectorNumber).toBe(0);
    expect(res.ownerHandle).toBeTruthy();
    expect(res.player.turns).toBe(before!.turns - 1);
    // Destroying someone ELSE's beacon grants nothing — no inventory change.
    const [afterDestroy] = await db.select().from(players).where(eq(players.id, raider.playerId));
    expect((afterDestroy!.inventory as Record<string, number>).nav_beacon ?? 0).toBe(
      (before!.inventory as Record<string, number>).nav_beacon ?? 0
    );

    // The beacon is gone from the owner's list, not just hidden.
    expect(await db.select().from(navBeacons).where(eq(navBeacons.id, dropped.beaconId))).toEqual([]);

    // PUBLIC story: playerId null is the feed's visibility rule for galaxy-wide.
    const [story] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "BeaconDestroyed")));
    expect(story).toBeTruthy();
    expect(story!.playerId).toBeNull();
    expect(story!.payload).toMatchObject({ sectorNumber: 0, ownerPlayerId: owner.playerId });
    expect((story!.payload as Record<string, unknown>).destroyerHandle).toBeTruthy();
  });

  it("a beacon that does not exist is NOT_FOUND, and an empty turn tank blocks the destroy", async () => {
    const w = await extrasWorld();
    const owner = await enroll(w.id);
    const raider = await enroll(w.id);
    await expect(raider.caller.navExtras.removeBeacon({ beaconId: randomUUID() })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const dropped = await owner.caller.navExtras.deployBeacon({ message: "still mine" });
    await db.update(players).set({ turns: 0 }).where(eq(players.id, raider.playerId));
    await expect(raider.caller.navExtras.removeBeacon({ beaconId: dropped.beaconId })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    // Nothing partial: the beacon survives a refused attempt.
    expect(await db.select().from(navBeacons).where(eq(navBeacons.id, dropped.beaconId))).toHaveLength(1);
  });

  it("notes attach only to known sectors, private by design", async () => {
    const w = await extrasWorld();
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.navExtras.setNote({ sectorNumber: 1, note: "ambush corridor — avoid at low shields" });
    const [visit] = await db
      .select()
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, a.playerId), eq(sectorVisits.sectorNumber, 1)));
    expect(visit!.note).toContain("ambush corridor");
    await expect(a.caller.navExtras.setNote({ sectorNumber: 9, note: "x" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // The listing names its timestamp honestly: sector_visits keeps only a
    // last-visit time, so the wire says lastVisitedAt (v2.0.8 — it used to
    // ship as `updatedAt`, which no column ever meant).
    const { notes } = await a.caller.navExtras.notes();
    const row = notes.find((n) => n.sectorNumber === 1)!;
    expect(row.note).toContain("ambush corridor");
    expect(new Date(row.lastVisitedAt).getTime()).toBe(visit!.lastVisitedAt.getTime());
    expect(row).not.toHaveProperty("updatedAt");
  });
});

describe("landmark interaction", () => {
  it("payouts drain the budget to depletion (public event), cooldown gates repeats, jump gates scatter", async () => {
    const w = await extrasWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);

    // Crystal garden: 5,000cr payout from an 8,000 budget.
    const first = await interactLandmark(db, { playerId: a.playerId, rng: () => 0.5, sectorCount: 10 });
    expect(first).toMatchObject({ effect: "lore_cache", creditsGained: 5_000, budgetRemaining: 3_000, depleted: false });

    // Cooldown: same player bounces.
    await expect(interactLandmark(db, { playerId: a.playerId, rng: () => 0.5, sectorCount: 10 })).rejects.toMatchObject({
      code: "COOLDOWN",
    });

    // Second player drains the rest — partial payout + depletion event.
    const second = await interactLandmark(db, { playerId: b.playerId, rng: () => 0.5, sectorCount: 10 });
    expect(second).toMatchObject({ creditsGained: 3_000, budgetRemaining: 0, depleted: true });

    // Jump gate: dead_star teleports somewhere else and records the visit.
    await db.update(landmarks).set({ landmarkType: "dead_star", lootBudget: null }).where(eq(landmarks.id, w.ruins.id));
    const c = await enroll(w.id);
    const jumped = await interactLandmark(db, { playerId: c.playerId, rng: () => 0.73, sectorCount: 10 });
    expect(jumped.effect).toBe("jump_gate");
    expect(jumped.jumpedTo).toBe(7);
    expect(jumped.player.sectorNumber).toBe(7);
  });
});
