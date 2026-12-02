/**
 * Planet / season bug hunt (2026-09-22) over real Postgres:
 *
 *  1. a mid-season leave releases the leaver's planets (THE shared release)
 *  2. the release cleans cross-table residue; a claim inherits nothing stale
 *  3. a forced leader exit cuts every member loose from the dissolved corp
 *  4. collecting production between a boundary and the tick forfeits nothing
 *  5. planets.info's mineLayRules use the write path's gates (level + rank)
 *  6. attackPlanet locks the owner BEFORE the planet (no deadlock vs owner writes)
 *  7. raids and captures break the attacker's cloak
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  planets,
  players,
  pooledShips,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  tradingPosts,
  type Db,
} from "@bbs/db";
import { DEFAULT_PLANET_CONFIG, DEFAULT_SHIP_CATALOG, getCycleBoundary } from "@bbs/domain";
import { leaveSeason } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPlanet, capturePlanet, collectProduction, runPlanetProductionTick } from "../repos/planets.js";
import { resetPlayerSeasonState } from "../repos/players.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const VOLUMES = { fuel: 1, organics: 1, equipment: 2 };

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Sectors 0 — 1 — 2 — 3; planets in sector 2 (legal deploy space). */
async function world() {
  const id = `hunt-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 4,
    seed: "s",
    pvpEnabled: true,
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const, territory: "federation" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 2, gridX: 2, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 3, gridX: 3, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3)]);
  const mk = async () => {
    const [p] = await db
      .insert(planets)
      .values({ galaxyId: id, sectorNumber: 2, name: `H-${randomUUID().slice(0, 6)}`, planetType: "terran" })
      .returning();
    return p!;
  };
  return { id, planet: await mk(), second: await mk() };
}

async function enroll(galaxyId: string, opts: { credits?: number; xp?: number } = {}) {
  const uid = `hunt-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Hunt ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: opts.xp ?? 250_000, level: 50, credits: opts.credits ?? 1_000_000, sectorNumber: 2 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function activeShip(playerId: string) {
  const [s] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return s!;
}

async function planetRow(id: string) {
  const [p] = await db.select().from(planets).where(eq(planets.id, id));
  return p!;
}

/** Dress a claimed planet with every kind of holder state the release must clear. */
async function dressPlanet(galaxyId: string, planetId: string, parkedShipId: string) {
  await db
    .update(planets)
    .set({
      storage: { fuel: 40, organics: 0, equipment: 0 },
      storageCost: { fuel: 77 },
      structures: { warehouse: 2, habitat: 0, factory: 0, shield: 0, barracks: 1, citadel: 0 },
      garrison: 50,
      isStarbase: true,
      vaultCredits: 12_345,
      vaultItems: { beacon: 2 },
    })
    .where(eq(planets.id, planetId));
  await db.insert(tradingPosts).values({ galaxyId, planetId });
  await db.insert(pooledShips).values({
    galaxyId,
    planetId,
    donorHandle: "donor",
    classKey: "merchant_cruiser",
    name: "Pool Hull",
    holds: 20,
    shields: 10,
    fighters: 10,
    torps: 0,
    hull: 100,
  });
  await db.update(ships).set({ landedOnPlanet: planetId }).where(eq(ships.id, parkedShipId));
}

async function expectReleased(planetId: string, parkedShipId: string) {
  const p = await planetRow(planetId);
  expect(p).toMatchObject({
    ownerPlayerId: null,
    acquiredVia: null,
    isStarbase: false,
    garrison: 0,
    structures: {},
    storage: {},
    storageCost: {},
    vaultCredits: 0,
    vaultItems: {},
  });
  expect(p.population).toBeGreaterThan(0); // intact-but-unowned
  expect(await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, planetId))).toHaveLength(0);
  expect(await db.select().from(pooledShips).where(eq(pooledShips.planetId, planetId))).toHaveLength(0);
  const [parked] = await db.select().from(ships).where(eq(ships.id, parkedShipId));
  expect(parked!.landedOnPlanet).toBeNull(); // launched into the sector
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "hunt-tests");
  await seedShipCatalog(db, "hunt-tests");
  await seedPlanetConfig(db, "hunt-tests");
  await seedOrdnanceCatalog(db, "hunt-tests");
  await seedItemsCatalog(db, "hunt-tests");
});

describe("1+2. leaving releases planets through the ONE release", () => {
  it("a mid-season leave releases the planet and clears pool/landed/post/cost residue", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    const visitor = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    const visitorShip = await activeShip(visitor.playerId);
    await dressPlanet(w.id, w.planet.id, visitorShip.id);

    await owner.caller.season.leave();
    await expectReleased(w.planet.id, visitorShip.id);

    // The next claimant starts clean.
    await visitor.caller.planets.claim({ planetId: w.planet.id });
    expect(await planetRow(w.planet.id)).toMatchObject({ ownerPlayerId: visitor.playerId, storageCost: {}, vaultCredits: 0, isStarbase: false });
  });

  it("the admin season-state reset runs the same release", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    const visitor = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    const visitorShip = await activeShip(visitor.playerId);
    await dressPlanet(w.id, w.planet.id, visitorShip.id);

    const { summary } = await resetPlayerSeasonState(db, { playerId: owner.playerId });
    expect(summary).toMatchObject({ planets: 1, tradingPosts: 1 });
    await expectReleased(w.planet.id, visitorShip.id);
  });

  it("a claim never inherits stale holder state left on an unowned row", async () => {
    const w = await world();
    const claimant = await enroll(w.id);
    // A legacy row: unowned, but still carrying a previous holder's residue.
    await db
      .update(planets)
      .set({ storageCost: { fuel: 900 }, vaultCredits: 5_000, vaultItems: { beacon: 1 }, isStarbase: true })
      .where(eq(planets.id, w.planet.id));
    await db.insert(pooledShips).values({
      galaxyId: w.id,
      planetId: w.planet.id,
      donorHandle: "ghost",
      classKey: "merchant_cruiser",
      name: "Ghost Hull",
      holds: 20,
      shields: 10,
      fighters: 10,
      torps: 0,
      hull: 100,
    });

    await claimant.caller.planets.claim({ planetId: w.planet.id });
    expect(await planetRow(w.planet.id)).toMatchObject({ storageCost: {}, vaultCredits: 0, vaultItems: {}, isStarbase: false });
    expect(await db.select().from(pooledShips).where(eq(pooledShips.planetId, w.planet.id))).toHaveLength(0);
  });
});

describe("3. forced leader exit dissolves the corp for EVERY member", () => {
  it("nulls players.corpId for members so they can join/found again", async () => {
    const w = await world();
    const leader = await enroll(w.id);
    const member = await enroll(w.id);
    const { corp } = await leader.caller.corps.create({ name: `Wedge ${randomUUID().slice(0, 4)}` });
    await member.caller.corps.join({ corpId: corp.id });
    expect((await db.select().from(players).where(eq(players.id, member.playerId)))[0]!.corpId).toBe(corp.id);

    await leaveSeason(db, { playerId: leader.playerId, force: true });

    const [after] = await db.select().from(players).where(eq(players.id, member.playerId));
    expect(after!.corpId).toBeNull();
    // No longer wedged: the member can found a corp of their own.
    const refounded = await member.caller.corps.create({ name: `Free ${randomUUID().slice(0, 4)}` });
    expect(refounded.corp.id).not.toBe(corp.id);
  });
});

describe("4. collecting production never forfeits a tick", () => {
  it("a collect between a 4h boundary and the tick leaves the tick its cycle — and ticks don't double", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    const boundary = getCycleBoundary(new Date()).nextBoundary;
    // State as the PREVIOUS tick left it: staged output, nextTick = this boundary.
    await db
      .update(planets)
      .set({ productionReady: true, dailyOutput: { fuel: 5, organics: 5, equipment: 0 }, nextTick: boundary })
      .where(eq(planets.id, w.planet.id));

    // Collect 30s after the boundary, before the worker's tick reaches it.
    await collectProduction(db, {
      playerId: owner.playerId,
      planetId: w.planet.id,
      config: DEFAULT_PLANET_CONFIG,
      now: new Date(boundary.getTime() + 30_000),
    });
    expect((await planetRow(w.planet.id)).nextTick!.getTime()).toBe(boundary.getTime());

    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(boundary.getTime() + 120_000));
    const ticked = await planetRow(w.planet.id);
    // The tick ran for this cycle (auto-collect: output landed in storage).
    expect(Object.values(ticked.dailyOutput as Record<string, number>).some((n) => n > 0)).toBe(true);
    expect(ticked.nextTick!.getTime()).toBe(boundary.getTime() + 4 * 3600_000);

    // A second run inside the same cycle is a no-op (no double production).
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(boundary.getTime() + 180_000));
    const again = await planetRow(w.planet.id);
    expect(again.population).toBe(ticked.population);
    expect(again.dailyOutput).toEqual(ticked.dailyOutput);
  });
});

describe("5. planets.info's minelay preview agrees with the write path", () => {
  it("shows the level gate the router enforces", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await db
      .update(planets)
      .set({ truceUntil: null, garrison: 600, structures: { barracks: 3 } })
      .where(eq(planets.id, w.planet.id));
    await db.update(players).set({ xp: 0, level: 1 }).where(eq(players.id, owner.playerId));

    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.mineLayRules.canLay).toBe(false);
    expect(info.mineLayRules.blockedReason).toContain("Requires level");
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      message: info.mineLayRules.blockedReason,
    });
  });

  it("a corp officer may lay under a closed build policy — and the preview says so", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    const officer = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await db
      .update(planets)
      .set({ truceUntil: null, garrison: 600, structures: { barracks: 3 } })
      .where(eq(planets.id, w.planet.id));
    const { corp } = await owner.caller.corps.create({ name: `Rank ${randomUUID().slice(0, 4)}` });
    await officer.caller.corps.join({ corpId: corp.id });
    await owner.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });

    const info = await officer.caller.planets.info({ planetId: w.planet.id });
    expect(info.mineLayRules).toMatchObject({ canLay: true, blockedReason: null });
    const laid = await officer.caller.planets.layMines({ planetId: w.planet.id, mines: 1 });
    expect(laid.mines).toBe(1);
  });
});

describe("6+7. siege lock order and cloak", () => {
  async function siegeSetup() {
    const w = await world();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await db.update(players).set({ credits: 100_000 }).where(eq(players.id, owner.playerId));
    await db
      .update(planets)
      .set({ truceUntil: null, garrison: 0, structures: {}, storage: { fuel: 100, organics: 0, equipment: 0 } })
      .where(eq(planets.id, w.planet.id));
    await db
      .update(ships)
      .set({ fighters: 2_000, shields: 500, torps: 20 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));
    return { w, owner, attacker };
  }
  const raid = (playerId: string, planetId: string) =>
    attackPlanet(db, {
      playerId,
      planetId,
      config: DEFAULT_PLANET_CONFIG,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: () => 0,
    });

  it("a raid waits on an owner-side (owner → planet) transaction instead of deadlocking", async () => {
    const { w, owner, attacker } = await siegeSetup();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    let attack: ReturnType<typeof raid> | undefined;
    // Owner-side write in the canonical order: owner row, then planet row.
    await db.transaction(async (tx) => {
      await tx.select().from(players).where(eq(players.id, owner.playerId)).for("update");
      attack = raid(attacker.playerId, w.planet.id);
      await sleep(300); // the raid is now queued on a lock
      await tx.select().from(planets).where(eq(planets.id, w.planet.id)).for("update");
      await tx.update(planets).set({ population: 60 }).where(eq(planets.id, w.planet.id));
    });
    const result = await attack!;
    expect(result.won).toBe(true);

    // The wallet skim landed as a delta on the real balance.
    const [ownerAfter] = await db.select().from(players).where(eq(players.id, owner.playerId));
    expect(result.lootCredits).toBeGreaterThan(0);
    expect(ownerAfter!.credits).toBe(100_000 - result.lootCredits);
  });

  it("raiding and capturing break the attacker's cloak", async () => {
    const { w, attacker } = await siegeSetup();
    const cloak = () =>
      db
        .update(players)
        .set({ cloakedUntil: new Date(Date.now() + 3600_000) })
        .where(eq(players.id, attacker.playerId));
    const cloakOf = async () => (await db.select().from(players).where(eq(players.id, attacker.playerId)))[0]!.cloakedUntil;

    await cloak();
    await raid(attacker.playerId, w.planet.id);
    expect(await cloakOf()).toBeNull();

    await db.update(planets).set({ garrison: 0 }).where(eq(planets.id, w.planet.id));
    await cloak();
    await capturePlanet(db, { playerId: attacker.playerId, planetId: w.planet.id, config: DEFAULT_PLANET_CONFIG });
    expect(await cloakOf()).toBeNull();
  });
});
