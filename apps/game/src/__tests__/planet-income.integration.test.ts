/**
 * W2 planet income — #354 (dividend on deposited units only), #355 (posts
 * sell into the same-sector port at its live price), #356 (till auto-banks).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  tradingPosts,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PLANET_CONFIG,
  effectiveUnitPrices,
  exportDividend,
  initialPortStock,
  planetProduction,
  tradingPostAnchor,
} from "@bbs/domain";
import { runTradingPostAutoBank, runTradingPostSales, TRADING_POST } from "@bbs/jobs";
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

async function world(opts: { port?: boolean } = {}) {
  const id = `pi-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "PI World", planetType: "terran" }).returning();
  let portId: string | null = null;
  if (opts.port) {
    const standard = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
    const [p] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Local Port", archetype: "standard" }).returning();
    await db.insert(portStock).values(initialPortStock(standard, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: p!.id, ...r })));
    portId = p!.id;
  }
  return { id, planet: planet!, portId };
}

async function enroll(galaxyId: string) {
  const uid = `pi-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pi ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 500_000, alignment: 0 }).where(eq(players.id, player.id));
  return { caller, playerId: player.id };
}

async function bankOf(playerId: string) {
  const [p] = await db.select({ bank: players.bankCredits }).from(players).where(eq(players.id, playerId));
  return p!.bank;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "pi-tests");
  await seedShipCatalog(db, "pi-tests");
});

describe("#354 export dividend pays only on deposited units", () => {
  it("an empty warehouse pays 45/unit on the cycle; a full one pays nothing", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    const [claimed] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    const perCycle = planetProduction(DEFAULT_PLANET_CONFIG, {
      structures: {},
      population: claimed!.population,
      populationCap: claimed!.populationCap,
      region: "middle",
    });

    await db.update(planets).set({ storage: {}, nextTick: null }).where(eq(planets.id, w.planet.id));
    const bank0 = await bankOf(owner.playerId);
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 5 * 3600_000));
    const paid = (await bankOf(owner.playerId)) - bank0;
    expect(DEFAULT_PLANET_CONFIG.exportCreditsPerUnit).toBe(45);
    expect(paid).toBe(Math.round((perCycle.fuel + perCycle.organics + perCycle.equipment) * 45));

    // Full storage: the cycle is dropped AND the dividend stops.
    const cap = claimed!.storageCap;
    await db.update(planets).set({ storage: { fuel: cap, organics: 0, equipment: 0 }, nextTick: null }).where(eq(planets.id, w.planet.id));
    const bank1 = await bankOf(owner.playerId);
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 9 * 3600_000));
    expect(await bankOf(owner.playerId)).toBe(bank1);

    // The planet screen tells the owner the dividend has stopped.
    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.production.exportCreditsPerCycle).toBe(0);
    expect(info.production.overflowNote).toContain("no export dividend");
  });

  it("the domain helper never pays on more than this cycle produced (legacy staged batches)", () => {
    const fresh = { fuel: 10, organics: 10, equipment: 10 };
    expect(exportDividend(DEFAULT_PLANET_CONFIG, fresh, { fuel: 17, organics: 5, equipment: 0 })).toBe((10 + 5) * 45);
  });
});

describe("#355 trading posts sell into the same-sector port", () => {
  async function postWith(w: Awaited<ReturnType<typeof world>>, stock: Record<string, number>) {
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    await db.update(tradingPosts).set({ stock }).where(eq(tradingPosts.planetId, w.planet.id));
    return owner;
  }

  it("sells at the port's live sell price and lands in its stock + pressure", async () => {
    const w = await world({ port: true });
    const owner = await postWith(w, { organics: 50 });
    const [before] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId!), eq(portStock.commodity, "organics")));
    const livePrice = effectiveUnitPrices(before!, before!.pressure, { buy: 1, sell: 1 }, DEFAULT_MARKET_CATALOG.tuning).sell;

    const res = await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
    const units = TRADING_POST.unitsPerTickPerLevel; // level 1
    expect(res).toMatchObject({ localUnits: units, floorUnits: 0, proceeds: units * livePrice });
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect(post!.accruedCredits).toBe(units * livePrice);
    expect((post!.stock as Record<string, number>).organics).toBe(50 - units);
    const [after] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId!), eq(portStock.commodity, "organics")));
    expect(after!.stock).toBe(Math.min(before!.maxStock, before!.stock + units));
    expect(after!.pressure).toBe(before!.pressure + units);

    // The planet screen names the outlet.
    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.tradingPost!.localPort).toMatchObject({ id: w.portId, name: "Local Port" });
    expect(info.tradingPostRules).toMatchObject({ localPortSales: true, tillAutoBankPct: 0.5 });

    // Pressure is shared: the next tick sells the same goods for no more.
    const res2 = await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
    expect(res2.proceeds).toBeLessThanOrEqual(res.proceeds);
  });

  it("a port-less sector keeps the storefront path (market floor × priceFactor)", async () => {
    const w = await world();
    const owner = await postWith(w, { organics: 50 });
    const res = await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
    const units = TRADING_POST.unitsPerTickPerLevel;
    const floor = Math.floor(units * tradingPostAnchor(DEFAULT_MARKET_CATALOG, "organics") * TRADING_POST.priceFactor);
    expect(res).toMatchObject({ localUnits: 0, floorUnits: units, proceeds: floor });
    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.tradingPost!.localPort).toBeNull();
  });

  it("localPortSales off → floor price even beside a port, port untouched", async () => {
    const w = await world({ port: true });
    await postWith(w, { organics: 50 });
    const res = await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG, new Date(), {
      localPortSales: false,
      tillAutoBankPct: 0.5,
    });
    expect(res.localUnits).toBe(0);
    const [row] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId!), eq(portStock.commodity, "organics")));
    expect(row!.pressure).toBe(0);
  });
});

describe("#356 the till auto-banks", () => {
  it("half the till reaches the owner's bank each tick; the rest stays robbable", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    await db.update(tradingPosts).set({ accruedCredits: 10_001 }).where(eq(tradingPosts.planetId, w.planet.id));
    const bank0 = await bankOf(owner.playerId);

    const res = await runTradingPostAutoBank(db, w.id);
    expect(res).toEqual({ posts: 1, banked: 5_000 });
    expect((await bankOf(owner.playerId)) - bank0).toBe(5_000);
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect(post!.accruedCredits).toBe(5_001);

    // 0% = the old fly-out-and-collect behaviour.
    expect(await runTradingPostAutoBank(db, w.id, { localPortSales: true, tillAutoBankPct: 0 })).toEqual({ posts: 0, banked: 0 });
  });

  it("an owner who left the season banks nothing (till untouched)", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    await db.update(tradingPosts).set({ accruedCredits: 8_000 }).where(eq(tradingPosts.planetId, w.planet.id));
    await db.update(players).set({ leftAt: new Date() }).where(eq(players.id, owner.playerId));
    expect(await runTradingPostAutoBank(db, w.id)).toEqual({ posts: 0, banked: 0 });
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect(post!.accruedCredits).toBe(8_000);
  });
});
