/**
 * Planet armory (#376) over real Postgres: the barracks builds torpedoes into
 * `planets.armory_torps` on the production tick, and `planets.loadArmory`
 * moves them — plus garrison fighters above the standing reserve — onto a
 * LANDED ship of the owner or an entitled corpmate (the #409 withdraw rule).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_PLANET_ARMORY_CONFIG, DEFAULT_PLANET_CONFIG, garrisonCapFor } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { runPlanetProductionTick } from "../repos/planets.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const A = DEFAULT_PLANET_ARMORY_CONFIG;
const RESERVE = Math.floor(garrisonCapFor(DEFAULT_PLANET_CONFIG, {}) * A.garrisonReserveFraction);

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: {
      uid,
      appCheckVerified: true,
      emailVerified: true,
      signInProvider: "google.com",
      email: `${uid}@test.local`,
    },
  });
}

async function world() {
  const id = `arm-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 3,
    seed: "s",
    pvpEnabled: true,
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db
    .insert(seasons)
    .values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    {
      galaxyId: id,
      number: 0,
      gridX: 0,
      gridY: 0,
      region: "fed_core" as const,
      territory: "federation" as const,
    },
    {
      galaxyId: id,
      number: 1,
      gridX: 1,
      gridY: 0,
      region: "middle" as const,
      territory: "unincorporated" as const,
    },
    {
      galaxyId: id,
      number: 2,
      gridX: 2,
      gridY: 0,
      region: "middle" as const,
      territory: "unincorporated" as const,
    },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
    { galaxyId: id, fromSector: 1, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 1 },
  ]);
  const [planet] = await db
    .insert(planets)
    .values({
      galaxyId: id,
      sectorNumber: 2,
      name: `Arm-${randomUUID().slice(0, 4)}`,
      planetType: "terran",
    })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, sector = 2) {
  const uid = `arm-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({
    displayName: `Arm ${randomUUID().replace(/-/g, "").slice(0, 7)}`,
  });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 1_000_000, sectorNumber: sector })
    .where(eq(players.id, player.id));
  // A hull with real bays (the starter scout carries no fighters/torps).
  await db
    .update(ships)
    .set({ classKey: "strike_frigate", fighters: 0, torps: 0 })
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  return { uid, caller, playerId: player.id };
}

async function claim(
  owner: Awaited<ReturnType<typeof enroll>>,
  planetId: string,
  opts: { garrison?: number; torps?: number; barracks?: number } = {},
) {
  await owner.caller.planets.claim({ planetId });
  await db
    .update(planets)
    .set({
      truceUntil: null,
      garrison: opts.garrison ?? 300,
      armoryTorps: opts.torps ?? 0,
      structures: {
        warehouse: 0,
        habitat: 0,
        factory: 0,
        shield: 0,
        barracks: opts.barracks ?? 2,
        citadel: 0,
      },
    })
    .where(eq(planets.id, planetId));
}

async function shipOf(playerId: string) {
  const [s] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return s!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "arm-tests");
  await seedShipCatalog(db, "arm-tests");
  await seedPlanetConfig(db, "arm-tests");
  await seedOrdnanceCatalog(db, "arm-tests");
  await seedItemsCatalog(db, "arm-tests");
});

describe("barracks torp production (#376)", () => {
  it("adds barracks × torpsPerBarracksLevel per tick and stops at the barracks-scaled cap", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await claim(owner, w.planet.id, { barracks: 2, torps: 0 });
    await db.update(planets).set({ nextTick: null }).where(eq(planets.id, w.planet.id));
    await runPlanetProductionTick(
      db,
      w.id,
      DEFAULT_PLANET_CONFIG,
      new Date(Date.now() + 5 * 3600_000),
    );
    let [row] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(row!.armoryTorps).toBe(2 * A.torpsPerBarracksLevel);

    const cap = 2 * A.torpCapPerBarracksLevel;
    await db
      .update(planets)
      .set({ armoryTorps: cap - 1, nextTick: null })
      .where(eq(planets.id, w.planet.id));
    await runPlanetProductionTick(
      db,
      w.id,
      DEFAULT_PLANET_CONFIG,
      new Date(Date.now() + 9 * 3600_000),
    );
    [row] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(row!.armoryTorps).toBe(cap);
  });
});

describe("planets.loadArmory (#376)", () => {
  it("loads torps and above-reserve fighters onto the landed ship for one turn", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await claim(owner, w.planet.id, { garrison: RESERVE + 10, torps: 30 });
    await owner.caller.planets.land({ planetId: w.planet.id });

    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.armory).toMatchObject({
      torps: 30,
      garrisonReserve: RESERVE,
      loadableFighters: 10,
      canLoad: true,
      turnCost: 1,
    });
    expect(info.armory!.shipRoom).not.toBeNull();

    const [before] = await db.select().from(players).where(eq(players.id, owner.playerId));
    const r = await owner.caller.planets.loadArmory({
      planetId: w.planet.id,
      fighters: 1000,
      torps: 1000,
    });
    const ship = await shipOf(owner.playerId);
    // Clamped: 10 fighters (garrison keeps its reserve), torps to the bay ceiling.
    expect(r.loaded.fighters).toBe(10);
    expect(r.loaded.torps).toBe(Math.min(30, info.armory!.shipRoom!.torps));
    expect(ship.fighters).toBe(10);
    expect(ship.torps).toBe(r.loaded.torps);
    expect(r.garrison).toBe(RESERVE);
    expect(r.armoryTorps).toBe(30 - r.loaded.torps);
    const [after] = await db.select().from(players).where(eq(players.id, owner.playerId));
    expect(after!.turns).toBe(before!.turns - 1);
    expect(after!.credits).toBe(before!.credits); // free: the barracks built them

    const [event] = await db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.playerId, owner.playerId),
          eq(outboxEvents.eventType, "PlanetArmoryLoaded"),
        ),
      );
    expect(event!.payload).toMatchObject({
      planetId: w.planet.id,
      fighters: 10,
      torps: r.loaded.torps,
    });
    expect(event!.payload).not.toHaveProperty("sectorNumber");

    // Nothing left above the reserve and the armory drained → honest refusal.
    await db.update(planets).set({ armoryTorps: 0 }).where(eq(planets.id, w.planet.id));
    await expect(
      owner.caller.planets.loadArmory({ planetId: w.planet.id, fighters: 5 }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  it("requires the ship to be landed on THIS planet", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await claim(owner, w.planet.id, { torps: 10 });
    await expect(
      owner.caller.planets.loadArmory({ planetId: w.planet.id, torps: 5 }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringMatching(/Land on the planet/),
    });
    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.armory).toMatchObject({ canLoad: false, shipRoom: null });
  });

  it("strangers get no armory and no location (#338)", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await claim(owner, w.planet.id, { torps: 10 });
    const stranger = await enroll(w.id, 0);
    const err = await stranger.caller.planets
      .loadArmory({ planetId: w.planet.id, torps: 1 })
      .catch((e) => e);
    expect(err.code).toBe("FORBIDDEN");
    expect(String(err.message)).not.toMatch(/sector|\b2\b/i);
    // A stranger standing in the sector sees the planet but not its armory.
    const local = await enroll(w.id, 2);
    const seen = await local.caller.planets.info({ planetId: w.planet.id });
    expect(seen.armory).toBeNull();
  });

  it("corpmates load only with rank or the planet.build policy (#409 withdraw rule)", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await claim(owner, w.planet.id, { torps: 10 });
    const { corp } = await owner.caller.corps.create({ name: `Arm ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId: corp.id });
    await mate.caller.planets.land({ planetId: w.planet.id });

    const info = await mate.caller.planets.info({ planetId: w.planet.id });
    expect(info.armory).toMatchObject({ torps: 10, canLoad: false });
    await expect(
      mate.caller.planets.loadArmory({ planetId: w.planet.id, torps: 3 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await owner.caller.corps.settings({ policies: { planet: { build: true } } });
    const r = await mate.caller.planets.loadArmory({ planetId: w.planet.id, torps: 3 });
    expect(r.loaded).toEqual({ fighters: 0, torps: 3 });
    expect((await shipOf(mate.playerId)).torps).toBe(3);
  });
});
