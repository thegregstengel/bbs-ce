/**
 * Hazard entry-damage integration tests — real router over real Postgres.
 * Fixture: a 6-sector chain 0-1-2-3-4-5 with radiation at 1 and 3 (always
 * triggers, flat 25 — deterministic through the router's CSPRNG), a nebula +
 * a zero-chance asteroid field at 2, radiation at 5 behind a wormhole 0 ↔ 5.
 * A galaxy-scoped `hazard_damage` override pins warpTransitChanceMultiplier
 * to 1 so warp pass-through hits are deterministic too.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  hazards,
  players,
  seasons,
  sectorLinks,
  sectors,
  ships,
  wormholes,
  type Db,
} from "@bbs/db";
import type { HazardDamageConfig } from "@bbs/domain";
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

/** Deterministic tuning: radiation always bites for flat 25, asteroid never, transit = full chance. */
const TEST_HAZARD_CONFIG: HazardDamageConfig = {
  types: {
    radiation_zone: { triggerChancePct: 100, damageMin: 25, damageMax: 25, effect: "shield_damage" },
    asteroid_field: { triggerChancePct: 0, damageMin: 10, damageMax: 20, effect: "shield_damage" },
    nebula: { triggerChancePct: 100, damageMin: 0, damageMax: 0, effect: "sensor_interference" },
  },
  warpTransitChanceMultiplier: 1,
};

async function hazardWorld() {
  const id = `hazard-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db
    .insert(sectors)
    .values([0, 1, 2, 3, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  const links = [];
  for (let n = 0; n < 5; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
  await db.insert(sectorLinks).values(links);

  await db.insert(hazards).values([
    { galaxyId: id, sectorNumber: 1, hazardType: "radiation_zone", damage: 25, triggerChance: 100 },
    { galaxyId: id, sectorNumber: 2, hazardType: "nebula", damage: 0, triggerChance: 100 },
    { galaxyId: id, sectorNumber: 2, hazardType: "asteroid_field", damage: 15, triggerChance: 20 },
    { galaxyId: id, sectorNumber: 3, hazardType: "radiation_zone", damage: 25, triggerChance: 100 },
    { galaxyId: id, sectorNumber: 5, hazardType: "radiation_zone", damage: 25, triggerChance: 100 },
  ]);
  const [wh] = await db
    .insert(wormholes)
    .values({ galaxyId: id, fromSector: 0, toSector: 5, bidirectional: true, stable: true })
    .returning();

  // Galaxy-scoped override beats the seeded global row (loader precedence).
  await db.insert(gameConfig).values({
    scope: `galaxy:${id}`,
    key: "hazard_damage",
    value: TEST_HAZARD_CONFIG,
    updatedBy: "hazard-tests",
  });

  const uid = `hazard-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Hz ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  return { id, caller, playerId: player.id, wormholeId: wh!.id };
}

async function setShields(playerId: string, shields: number) {
  await db.update(ships).set({ shields }).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

async function getShip(playerId: string) {
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)))
    .limit(1);
  return ship!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  // Landmark interactions award XP through the progression config.
  const { seedProgressionConfig } = await import("@bbs/db");
  await seedProgressionConfig(db, "hazard-tests");
});

describe("hazard damage on move arrival", () => {
  it("rolls the full chance on arrival, drops shields, and reports type + amount + sector", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);

    const result = await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(result.hazardDamage).toEqual({
      effects: [{ sectorNumber: 1, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 }],
      totalDamage: 25,
      hullDamage: 0,
      shipDestroyed: false,
    });
    expect((await getShip(w.playerId)).shields).toBe(75);
  });

  it("reports avoided + informational rolls with zero damage and untouched shields", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);
    await w.caller.nav.move({ fromSector: 0, toSector: 1 }); // -25 (radiation)

    const result = await w.caller.nav.move({ fromSector: 1, toSector: 2 });
    expect(result.hazardDamage?.totalDamage).toBe(0);
    expect(result.hazardDamage?.shipDestroyed).toBe(false);
    const byType = Object.fromEntries((result.hazardDamage?.effects ?? []).map((e) => [e.hazardType, e]));
    expect(byType.nebula).toMatchObject({ effect: "sensor_interference", damage: 0 });
    expect(byType.asteroid_field).toMatchObject({ effect: "avoided", damage: 0 }); // 0% chance in fixture config
    expect((await getShip(w.playerId)).shields).toBe(75);
  });

  it("is null when the destination has no hazards", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);
    await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    const back = await w.caller.nav.move({ fromSector: 1, toSector: 0 });
    expect(back.hazardDamage).toBeNull();
  });

  it("spills shield overflow to hull at x1.5 (hull spec §3.3): 10 shields vs 25 damage = 22 hull lost", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 10); // starter hull 40

    const result = await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(result.hazardDamage?.totalDamage).toBe(25); // the roll, not the absorbed amount (v1)
    expect(result.hazardDamage?.hullDamage).toBe(22); // floor((25-10) * 1.5)
    expect(result.hazardDamage?.shipDestroyed).toBe(false);
    const ship = await getShip(w.playerId);
    expect(ship.shields).toBe(0);
    expect(ship.hull).toBe(18); // 40 - 22
    expect(ship.fighters).toBe(0); // untouched
    expect(ship.torps).toBe(0); // untouched
  });

  it("destroys at hull 0 and auto-respawns the pod at sector 0 (hull spec §5/§6)", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 0);
    await db.update(ships).set({ hull: 1 }).where(and(eq(ships.playerId, w.playerId), eq(ships.active, true)));

    const result = await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(result.hazardDamage?.shipDestroyed).toBe(true);
    const [pilot] = await db.select().from(players).where(eq(players.id, w.playerId));
    expect(pilot!.turns).toBe(0);
    expect(pilot!.sectorNumber).toBe(0); // auto branch: no starbase
    expect(pilot!.podChoice).toBeNull();
    expect((pilot!.stats as Record<string, number>).deaths).toBe(1); // 2026-10-08: every destruction is a death
    const ship = await getShip(w.playerId);
    expect(ship.classKey).toBe("starter_scout"); // free starter granted
    expect(ship.hull).toBe(40);
  });
});

describe("hazard damage exemptions", () => {
  it("does NOT apply on STABLE wormhole transit (wormholes bypass everything)", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);

    const out = await w.caller.nav.wormhole({ wormholeId: w.wormholeId });
    expect(out.player.sectorNumber).toBe(5); // radiation sector — reached unharmed
    expect((await getShip(w.playerId)).shields).toBe(100);
    expect(out.hazardDamage).toBeNull();
  });
});

describe("forced-jump arrivals roll hazards (§16 ruling)", () => {
  it("unstable wormhole SCATTER rolls the full-chance arrival roll; deterministic via injected rng", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);
    const [unstable] = await db
      .insert(wormholes)
      .values({ galaxyId: w.id, fromSector: 0, toSector: 4, bidirectional: true, stable: false })
      .returning();

    // rng sequence: 0.1 → scatter fires (< 0.2); 0.9 → target floor(0.9×6)=5
    // (radiation); hazard rng: 0 → trigger hits, 0 → damageMin (flat 25).
    const rolls = [0.1, 0.9];
    const { wormholeTransit } = await import("../repos/nav.js");
    const out = await wormholeTransit(db, {
      playerId: w.playerId,
      wormholeId: unstable!.id,
      rng: () => rolls.shift() ?? 0,
      hazard: { config: TEST_HAZARD_CONFIG, rng: () => 0 },
    });
    expect(out.scattered).toBe(true);
    expect(out.player.sectorNumber).toBe(5);
    expect(out.hazardDamage).toEqual({
      effects: [{ sectorNumber: 5, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 }],
      totalDamage: 25,
      hullDamage: 0,
      shipDestroyed: false,
    });
    expect((await getShip(w.playerId)).shields).toBe(75);
  });

  it("unstable transit WITHOUT a scatter stays exempt (only scatters are forced jumps)", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);
    const [unstable] = await db
      .insert(wormholes)
      .values({ galaxyId: w.id, fromSector: 0, toSector: 5, bidirectional: true, stable: false })
      .returning();

    const { wormholeTransit } = await import("../repos/nav.js");
    const out = await wormholeTransit(db, {
      playerId: w.playerId,
      wormholeId: unstable!.id,
      rng: () => 0.99, // scatter roll misses (>= 0.2)
      hazard: { config: TEST_HAZARD_CONFIG, rng: () => 0 },
    });
    expect(out.scattered).toBe(false);
    expect(out.player.sectorNumber).toBe(5); // radiation sector — smooth exit, unharmed
    expect(out.hazardDamage).toBeNull();
    expect((await getShip(w.playerId)).shields).toBe(100);
  });

  it("landmark jump gates (dead-star transit) roll arrival hazards and report the hits", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);
    const { landmarks } = await import("@bbs/db");
    await db.insert(landmarks).values({
      galaxyId: w.id,
      sectorNumber: 0,
      name: "The Cinder",
      landmarkType: "dead_star",
      unique: true,
    });

    // resolveScatter rng 0.5 → floor(0.5×6)=3 (radiation); hazard rng 0 → hit for 25.
    const { interactLandmark } = await import("../repos/navExtras.js");
    const out = await interactLandmark(db, {
      playerId: w.playerId,
      rng: () => 0.5,
      sectorCount: 6,
      hazard: { config: TEST_HAZARD_CONFIG, rng: () => 0 },
    });
    expect(out.effect).toBe("jump_gate");
    expect(out.jumpedTo).toBe(3);
    expect(out.player.sectorNumber).toBe(3);
    expect(out.hazardDamage).toEqual({
      effects: [{ sectorNumber: 3, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 }],
      totalDamage: 25,
      hullDamage: 0,
      shipDestroyed: false,
    });
    expect((await getShip(w.playerId)).shields).toBe(75);
  });

  it("non-jump landmark interactions never roll hazards", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 100);
    const { landmarks } = await import("@bbs/db");
    // Sector 0 carries no hazard rows, but the guard is structural: no jump, no roll.
    await db.insert(landmarks).values({
      galaxyId: w.id,
      sectorNumber: 0,
      name: "Precursor Ruins",
      landmarkType: "ancient_ruins",
      unique: true,
      lootBudget: 10_000,
    });
    const { interactLandmark } = await import("../repos/navExtras.js");
    const out = await interactLandmark(db, {
      playerId: w.playerId,
      rng: () => 0.5,
      sectorCount: 6,
      hazard: { config: TEST_HAZARD_CONFIG, rng: () => 0 },
    });
    expect(out.jumpedTo).toBeNull();
    expect(out.hazardDamage).toBeNull();
  });
});

describe("hazard damage on warp", () => {
  /** Visit 1..3 the legitimate way and return to 0 (radiation at 1 and 3 bites along the way). */
  async function walkOutAndBack(w: Awaited<ReturnType<typeof hazardWorld>>) {
    for (let n = 0; n < 3; n++) await w.caller.nav.move({ fromSector: n, toSector: n + 1 });
    for (let n = 3; n > 0; n--) await w.caller.nav.move({ fromSector: n, toSector: n - 1 });
  }

  it("rolls pass-through sectors at the transit chance and the destination at full chance", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 1000);
    await walkOutAndBack(w);
    // Fixture-grant a warp drive (the ship-purchase path is exercised in warp tests).
    const ship = await getShip(w.playerId);
    await db
      .update(ships)
      .set({ upgrades: { ...(ship.upgrades as object), warpDrive: { installed: true, level: 1 } } })
      .where(eq(ships.id, ship.id));
    await setShields(w.playerId, 200);

    const result = await w.caller.nav.warp({ toSector: 3 });
    expect(result.route).toEqual([1, 2, 3]);
    // Transit multiplier is pinned to 1: radiation@1 (pass-through) + radiation@3
    // (arrival) both hit; nebula/asteroid@2 never produce pass-through damage.
    expect(result.hazardDamage?.effects).toEqual([
      { sectorNumber: 1, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 },
      { sectorNumber: 3, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 },
    ]);
    expect(result.hazardDamage?.totalDamage).toBe(50);
    expect((await getShip(w.playerId)).shields).toBe(150);
  });

  it("applies at a tesseract destination (no pass-through hops, arrival not exempt)", async () => {
    const w = await hazardWorld();
    await setShields(w.playerId, 1000);
    await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    await w.caller.nav.move({ fromSector: 1, toSector: 0 });
    const ship = await getShip(w.playerId);
    await db
      .update(ships)
      .set({ upgrades: { ...(ship.upgrades as object), tesseract: { installed: true } } })
      .where(eq(ships.id, ship.id));
    await setShields(w.playerId, 100);

    const result = await w.caller.nav.warp({ toSector: 1, useTesseract: true });
    expect(result.hazardDamage).toEqual({
      effects: [{ sectorNumber: 1, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 }],
      totalDamage: 25,
      hullDamage: 0,
      shipDestroyed: false,
    });
    expect((await getShip(w.playerId)).shields).toBe(75);
  });
});
