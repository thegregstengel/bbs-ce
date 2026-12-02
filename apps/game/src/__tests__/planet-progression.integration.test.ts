/**
 * Planet progression:
 *  (a) the `planets` XP source — structure builds scale by level reached,
 *      colonize pays per worker, all through THE one award path + telemetry
 *  (b) planet_upgraded mission objectives finally advance
 *  (c) auto-collect — the tick deposits each cycle into storage up to the
 *      cap, drops the overflow, and planets.info says so
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  events,
  galaxies,
  planets,
  playerEventProgress,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  xpDaily,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_PLANET_CONFIG,
  awardXp,
  colonizeXp,
  depositProduction,
  planetProduction,
  storageUsed,
  structureBuildXp,
} from "@bbs/domain";
import { getProgressionConfig, getXpMultiplier } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { runPlanetProductionTick } from "../repos/planets.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `pprog-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db
    .insert(sectors)
    .values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const });
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: `PP-${randomUUID().slice(0, 6)}`, planetType: "terran" })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string) {
  const uid = `pprog-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 5_000_000, sectorNumber: 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

const xpOf = async (playerId: string) => (await db.select().from(players).where(eq(players.id, playerId)))[0]!.xp;
const planetRow = async (id: string) => (await db.select().from(planets).where(eq(planets.id, id)))[0]!;

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "pprog-tests");
  await seedShipCatalog(db, "pprog-tests");
  await seedPlanetConfig(db, "pprog-tests");
});

describe("(a) planets XP source", () => {
  it("defaults scale with the level reached — a level-5 citadel pays meaningfully", () => {
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "warehouse", 1)).toBe(60);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "warehouse", 3)).toBe(180);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "citadel", 5)).toBe(900);
    // #585: starbase + trading post use the same formula (capstone weights).
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "starbase", 1)).toBe(1_500);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 1)).toBe(120);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 2)).toBe(240);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 3)).toBe(360);
    // Config, not literals: a season can retune the block partially.
    const tuned = { ...DEFAULT_PLANET_CONFIG, xp: { structureBaseXp: 10, structureWeights: { citadel: 10 } } };
    expect(structureBuildXp(tuned, "citadel", 5)).toBe(500);
    expect(structureBuildXp(tuned, "warehouse", 1)).toBe(10); // default weight survives the partial block
    expect(structureBuildXp(tuned, "starbase", 1)).toBe(250); // default starbase weight × retuned base
    expect(colonizeXp(DEFAULT_PLANET_CONFIG, 25)).toBe(25);
  });

  it("each structure level awards XP through the one path and lands in xp_daily as 'planets'", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    const progression = await getProgressionConfig(db, w.id);
    const multiplier = await getXpMultiplier(db, w.id);

    const x0 = await xpOf(a.playerId);
    await a.caller.planets.build({ planetId: w.planet.id, structure: "warehouse" });
    const l1 = awardXp(structureBuildXp(DEFAULT_PLANET_CONFIG, "warehouse", 1), "planets", progression, multiplier);
    expect(await xpOf(a.playerId)).toBe(x0 + l1);
    await a.caller.planets.build({ planetId: w.planet.id, structure: "warehouse" });
    const l2 = awardXp(structureBuildXp(DEFAULT_PLANET_CONFIG, "warehouse", 2), "planets", progression, multiplier);
    expect(await xpOf(a.playerId)).toBe(x0 + l1 + l2);
    expect(l2).toBeGreaterThan(l1);

    const [telemetry] = await db
      .select()
      .from(xpDaily)
      .where(and(eq(xpDaily.playerId, a.playerId), eq(xpDaily.source, "planets")));
    expect(telemetry).toMatchObject({ gained: l1 + l2, awards: 2 });
  });

  it("colonize pays per worker actually deployed", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    await db.update(players).set({ inventory: { mining_workers: 40 } }).where(eq(players.id, a.playerId));
    const progression = await getProgressionConfig(db, w.id);
    const multiplier = await getXpMultiplier(db, w.id);

    const x0 = await xpOf(a.playerId);
    const r = await a.caller.planets.colonize({ planetId: w.planet.id, workers: 40 });
    expect(r.deployed).toBe(40);
    expect(await xpOf(a.playerId)).toBe(x0 + awardXp(colonizeXp(DEFAULT_PLANET_CONFIG, 40), "planets", progression, multiplier));
  });
});

describe("(b) planet_upgraded objectives advance", () => {
  it("every structure level built dispatches planet_upgraded", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    const eventId = `${w.id}__adhoc__upgrade`;
    await db.insert(events).values({
      id: eventId,
      galaxyId: w.id,
      cadence: "adhoc",
      status: "active",
      tier: "easy",
      title: "Build Up",
      description: "Upgrade your colony twice",
      objectives: [{ id: "o1", description: "Upgrade a planet", actionType: "planet_upgraded", target: { kind: "any" }, count: 2, required: true }],
      rewards: { credits: 100, xp: 10, turns: 0 },
      endAt: new Date(Date.now() + 24 * 3600_000),
    });
    await a.caller.events.list(); // lazy-enroll

    await a.caller.planets.build({ planetId: w.planet.id, structure: "warehouse" });
    await a.caller.planets.build({ planetId: w.planet.id, structure: "habitat" });

    const list = await a.caller.events.list();
    const ev = list.events.find((e) => e.id === eventId)!;
    expect(ev.objectives[0]!.progress).toBe(2);
    expect(ev.claimable).toBe(true);
    const [row] = await db
      .select()
      .from(playerEventProgress)
      .where(and(eq(playerEventProgress.playerId, a.playerId), eq(playerEventProgress.eventId, eventId)));
    expect(row!.status).toBe("completed");
  });
});

describe("(c) auto-collect", () => {
  it("depositProduction scales to fit and reports the dropped remainder", () => {
    const r = depositProduction({ fuel: 90, organics: 0, equipment: 0 }, 100, { fuel: 10, organics: 5, equipment: 5 });
    // 10 free of a 25-volume cycle → ratio 0.4
    expect(r.deposited).toEqual({ fuel: 4, organics: 2, equipment: 2 });
    expect(r.dropped).toEqual({ fuel: 6, organics: 3, equipment: 3 });
    expect(storageUsed(r.storage)).toBeLessThanOrEqual(100);
    const full = depositProduction({ fuel: 100 }, 100, { fuel: 10, organics: 0, equipment: 0 });
    expect(full.deposited.fuel).toBe(0);
    expect(full.dropped.fuel).toBe(10);
  });

  it("the tick deposits into storage, never past the cap, and planets.info names the overflow", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    const claimed = await planetRow(w.planet.id);
    const perCycle = planetProduction(DEFAULT_PLANET_CONFIG, {
      structures: {},
      population: claimed.population,
      populationCap: claimed.populationCap,
      region: "middle",
    });

    let info = await a.caller.planets.info({ planetId: w.planet.id });
    expect(info.production).toMatchObject({ autoCollect: true, perCycle, overflowPerCycle: 0, overflowNote: null });

    // Nearly full: 5 units of room left.
    const cap = claimed.storageCap;
    await db
      .update(planets)
      .set({ storage: { fuel: cap - 5, organics: 0, equipment: 0 }, nextTick: null })
      .where(eq(planets.id, w.planet.id));
    info = await a.caller.planets.info({ planetId: w.planet.id });
    expect(info.production.storageFree).toBe(5);
    expect(info.production.overflowPerCycle).toBe(storageUsed(perCycle) - 5);
    expect(info.production.overflowNote).toContain("drop");

    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 5 * 3600_000));
    const ticked = await planetRow(w.planet.id);
    expect(storageUsed(ticked.storage as Record<string, number>)).toBeLessThanOrEqual(cap);
    expect(ticked.productionReady).toBe(false);

    // Completely full: the whole cycle is dropped, and the screen says so.
    await db.update(planets).set({ storage: { fuel: cap, organics: 0, equipment: 0 }, nextTick: null }).where(eq(planets.id, w.planet.id));
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 9 * 3600_000));
    const full = await planetRow(w.planet.id);
    expect(full.storage).toEqual({ fuel: cap, organics: 0, equipment: 0 });
    expect(full.dailyOutput).toEqual({ fuel: 0, organics: 0, equipment: 0 });
    info = await a.caller.planets.info({ planetId: w.planet.id });
    expect(info.production.overflowNote).toContain("full");
  });

  it("a row staged before the ruling flushes its batch on the next tick (nothing lost)", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    await db
      .update(planets)
      .set({ storage: {}, productionReady: true, dailyOutput: { fuel: 7, organics: 3, equipment: 1 }, nextTick: null })
      .where(eq(planets.id, w.planet.id));
    const before = await planetRow(w.planet.id);
    const perCycle = planetProduction(DEFAULT_PLANET_CONFIG, {
      structures: {},
      population: before.population,
      populationCap: before.populationCap,
      region: "middle",
    });
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 5 * 3600_000));
    const after = await planetRow(w.planet.id);
    expect(after.storage).toEqual({ fuel: perCycle.fuel + 7, organics: perCycle.organics + 3, equipment: perCycle.equipment + 1 });
    expect(after.productionReady).toBe(false);
  });
});
