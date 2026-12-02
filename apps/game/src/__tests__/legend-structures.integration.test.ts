/**
 * #377 Legend unlocks + #378 structure levels 6–8, over real Postgres:
 * the captain gates on planets.build, the per-caller gate view on
 * planets.info, the pinned starbase bar, the Legend section of the
 * Captain's Log, and the Legend 40 insignia sweep.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  planets,
  playerInsignia,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedPlanetConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_PLANET_CONFIG,
  LEGEND_INSIGNIA_KEY,
  levelForXp,
  structureCost,
  xpForLegendRank,
  xpForLevel,
  type ProgressionConfig,
} from "@bbs/domain";
import { runLegendInsigniaSweep } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { getProgressionConfig } from "../repos/config.js";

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
  const id = `lgd-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const });
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: `L-${randomUUID().slice(0, 4)}`, planetType: "terran" })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string) {
  const uid = `lgd-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Lgd ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  const progression = await getProgressionConfig(db, galaxyId);
  return { uid, caller, playerId: player.id, progression };
}

async function setXp(playerId: string, xp: number, progression: ProgressionConfig, extra: Record<string, unknown> = {}) {
  await db
    .update(players)
    .set({ xp, level: levelForXp(xp, progression.curve), sectorNumber: 0, ...extra })
    .where(eq(players.id, playerId));
}

const ALL_FIVE = { warehouse: 5, habitat: 5, factory: 5, shield: 5, barracks: 5, citadel: 5 };

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "lgd-tests");
  await seedShipCatalog(db, "lgd-tests");
  await seedPlanetConfig(db, "lgd-tests");
  await seedProgressionConfig(db, "lgd-tests");
});

describe("structure levels 6–8 (#378)", () => {
  it("level 6 needs L80, level 7 needs L100, level 8 needs Legend 10 — costs follow the multipliers", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const P = a.progression;
    await setXp(a.playerId, xpForLevel(79, P.curve), P, { credits: 50_000_000 });
    await a.caller.planets.claim({ planetId: w.planet.id });
    await db.update(planets).set({ structures: ALL_FIVE }).where(eq(planets.id, w.planet.id));

    await expect(a.caller.planets.build({ planetId: w.planet.id, structure: "factory" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Structure level 6 requires captain level 80 (you are level 79)",
    });

    await setXp(a.playerId, xpForLevel(80, P.curve), P);
    const six = await a.caller.planets.build({ planetId: w.planet.id, structure: "factory" });
    expect(six.level).toBe(6);
    expect(six.cost).toBe(structureCost(DEFAULT_PLANET_CONFIG, "factory", 6));

    await expect(a.caller.planets.build({ planetId: w.planet.id, structure: "factory" })).rejects.toMatchObject({
      message: expect.stringContaining("requires captain level 100"),
    });
    await setXp(a.playerId, xpForLevel(100, P.curve), P);
    expect((await a.caller.planets.build({ planetId: w.planet.id, structure: "factory" })).level).toBe(7);

    await expect(a.caller.planets.build({ planetId: w.planet.id, structure: "factory" })).rejects.toMatchObject({
      message: expect.stringContaining("Requires Legend 10"),
    });
    await setXp(a.playerId, xpForLegendRank(10, P)!, P);
    expect((await a.caller.planets.build({ planetId: w.planet.id, structure: "factory" })).level).toBe(8);
    await expect(a.caller.planets.build({ planetId: w.planet.id, structure: "factory" })).rejects.toMatchObject({
      message: expect.stringContaining("maximum level"),
    });
  });

  it("planets.info keeps structureMaxLevel at 5 for old clients and adds the cap + this caller's gates", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const P = a.progression;
    await setXp(a.playerId, xpForLevel(85, P.curve), P, { credits: 5_000_000 });
    await a.caller.planets.claim({ planetId: w.planet.id });
    await db.update(planets).set({ structures: { ...ALL_FIVE, citadel: 6 } }).where(eq(planets.id, w.planet.id));
    const info = await a.caller.planets.info({ planetId: w.planet.id });
    expect(info.structureMaxLevel).toBe(5);
    expect(info.structureLevelCap).toBe(8);
    expect(info.nextUpgradeCosts.factory).toBe(structureCost(DEFAULT_PLANET_CONFIG, "factory", 6));
    expect(info.nextUpgradeCosts.citadel).toBe(structureCost(DEFAULT_PLANET_CONFIG, "citadel", 7));
    expect(info.structureLevelGates).toEqual([
      { level: 6, minLevel: 80, minLegend: null, unlocked: true, blockedReason: null },
      { level: 7, minLevel: 100, minLegend: null, unlocked: false, blockedReason: "Structure level 7 requires captain level 100 (you are level 85)" },
      { level: 8, minLevel: 100, minLegend: 10, unlocked: false, blockedReason: expect.stringContaining("level 100") },
    ]);
  });

  it("the starbase bar stays pinned at all-six-at-5; existing starbases stay valid as structures climb", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const P = a.progression;
    await setXp(a.playerId, xpForLevel(100, P.curve), P, { credits: 50_000_000 });
    await a.caller.planets.claim({ planetId: w.planet.id });
    await db.update(planets).set({ structures: ALL_FIVE }).where(eq(planets.id, w.planet.id));
    const built = await a.caller.planets.buildStarbase({ planetId: w.planet.id });
    expect(built.planet.isStarbase).toBe(true);
    // Climbing past 5 on a starbase keeps it a starbase.
    const up = await a.caller.planets.build({ planetId: w.planet.id, structure: "shield" });
    expect(up.level).toBe(6);
    const [row] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(row!.isStarbase).toBe(true);
  });

  it("a planet with some structures at 6+ and the rest at 5 still qualifies for a starbase", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const P = a.progression;
    await setXp(a.playerId, xpForLevel(90, P.curve), P, { credits: 5_000_000 });
    await a.caller.planets.claim({ planetId: w.planet.id });
    await db.update(planets).set({ structures: { ...ALL_FIVE, warehouse: 7, factory: 6 } }).where(eq(planets.id, w.planet.id));
    expect((await a.caller.planets.buildStarbase({ planetId: w.planet.id })).planet.isStarbase).toBe(true);
  });
});

describe("Legend unlocks (#377)", () => {
  it("the Captain's Log carries a Legend section that shows near the cap", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const P = a.progression;
    await setXp(a.playerId, xpForLevel(50, P.curve), P);
    const early = await a.caller.progression.nextUnlocks();
    expect(early.legend).toMatchObject({ show: false, rank: 0 });
    expect(early.legend!.unlocks.map((u) => u.key)).toEqual(["hull.t7", "structure.l8", "luxury.top", "cosmetic.legend40"]);

    await setXp(a.playerId, xpForLegendRank(6, P)! + 5, P);
    const late = await a.caller.progression.nextUnlocks();
    expect(late.legend).toMatchObject({ show: true, rank: 6, xpIntoRank: 5 });
    expect(late.legend!.unlocks.map((u) => u.unlocked)).toEqual([true, false, false, false]);
    expect(late.legend!.unlocks[1]!.xpToGo).toBe(xpForLegendRank(10, P)! - (xpForLegendRank(6, P)! + 5));
  });

  it("the tick sweep mints the Legend 40 insignia once, only for Legend 40 captains", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const P = a.progression;
    await setXp(a.playerId, xpForLegendRank(40, P)!, P);
    await setXp(b.playerId, xpForLegendRank(39, P)!, P);
    expect(await runLegendInsigniaSweep(db, w.id, P)).toBe(1);
    expect(await runLegendInsigniaSweep(db, w.id, P)).toBe(0);
    const held = await db
      .select()
      .from(playerInsignia)
      .where(and(eq(playerInsignia.galaxyId, w.id), eq(playerInsignia.insigniaKey, LEGEND_INSIGNIA_KEY)));
    expect(held.map((r) => [r.playerId, r.slot, r.grantedBy])).toEqual([[a.playerId, "epithet", "legend"]]);
  });
});
