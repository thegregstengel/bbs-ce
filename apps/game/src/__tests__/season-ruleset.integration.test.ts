/**
 * W4 next-season ruleset (#384 #385 #387 #388) over real Postgres.
 *
 * Every rule is switched by a field pinned onto `galaxy:<id>` progression at
 * season creation. Two worlds, identical except for the pin:
 *  - LEGACY (no pin → the global row, like the live AstraPrime row that
 *    predates the fields): must behave exactly as before;
 *  - PINNED (pinSeasonProgression — what createSeason runs): the new rules.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  adminUsers,
  createDb,
  galaxies,
  gameLog,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  shipCargo,
  ships,
  seedProgressionConfig,
  seedShipCatalog,
  xpDaily,
  users,
  type Db,
} from "@bbs/db";
import {
  activeCaptainCount,
  getProgressionConfig,
  measurePreviousSeasonPace,
  pinSeasonProgression,
  setGameConfig,
} from "@bbs/jobs";
import { DEFAULT_MARKET_CATALOG, LADDER_CAP_TARGET_FRACTION, initialPortStock } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { eq } from "drizzle-orm";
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

async function buildPort(galaxyId: string, sectorNumber: number, archetypeKey: string) {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber, name: `${archetype.name} ${galaxyId.slice(-4)}`, archetype: archetypeKey })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

/** Agri + standard + tech ports in sector 0; `pinned` runs the season pinner first (what createSeason does). */
async function world(pinned: boolean) {
  const id = `w4r-${randomUUID().slice(0, 8)}`;
  if (pinned) await pinSeasonProgression(db, { galaxyId: id, durationDays: 180, updatedBy: "w4-test" });
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const agri = await buildPort(id, 0, "agri");
  const standard = await buildPort(id, 0, "standard");
  await buildPort(id, 0, "tech");
  const uid = `w4r-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `W4 ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  return { id, caller, playerId: player.id, agri, standard };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "w4-tests");
  await seedShipCatalog(db, "w4-tests");
  await seedProgressionConfig(db, "w4-tests");
});

describe("a galaxy WITHOUT the W4 fields behaves exactly as before", () => {
  it("trade XP: floor(subtotal / 500) on BOTH legs; legacy gates everywhere; epics as written", async () => {
    const w = await world(false);
    const config = await getProgressionConfig(db, w.id);
    expect(config.tradeXpMode).toBeUndefined();
    expect(config.epicScaling).toBeUndefined();

    const buy = await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 20 });
    expect(buy.player.xp).toBe(Math.floor(buy.totals.subtotal / 500));
    const sell = await w.caller.trade.sell({ portId: w.standard.id, commodity: "organics", units: 20 });
    expect(sell.player.xp - buy.player.xp).toBe(Math.floor(sell.totals.subtotal / 500));

    const tech = await w.caller.ship.techhub();
    expect(tech.modules.find((m) => m.key === "cargo_compressors")!.minLevel).toBe(5);
    expect(tech.modules.find((m) => m.key === "stealth_plating")!.minLevel).toBe(15);
    expect((await w.caller.hails.list()).minLevel).toBe(5);

    const goals = await w.caller.goals.list();
    const fed = goals.epicGoals.find((g) => g.id === "epic-federation-service")!;
    expect(fed.requirements[0]).toMatchObject({ target: 50, label: "Redeem 50 Federation bounty claims" });
    const merchant = goals.epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(merchant.requirements[0]!.target).toBe(4_000);
  });
});

describe("a newly created season gets the W4 rules", () => {
  it("season.create pins profit trade XP, the remapped gates, epic scaling and the 80% ladder — what the preview showed", async () => {
    const uid = `w4r-admin-${randomUUID().slice(0, 12)}`;
    const admin = callerFor(uid);
    await admin.player.bootstrap({ displayName: `W4A ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await db.insert(adminUsers).values({ userId: uid, role: "owner" }); // harness: admin bootstrap
    const id = `w4r-${randomUUID().slice(0, 8)}`;
    const preview = await admin.season.rulesetPreview({ id, durationDays: 180 });
    await admin.season.create({ id, name: "Next Season", seed: "s", sectorCount: 60, maxPlayers: 20, durationDays: 180 });
    const pinned = await getProgressionConfig(db, id);
    expect(pinned.tradeXpMode).toBe("profit");
    expect(pinned.epicScaling).toEqual({ seasonFactor: 6, populationReference: 100, populationFloor: 0.1 });
    expect(pinned.curve.divisor).toBe(preview.ladder.divisor);
    expect(pinned.ladder?.source).toBe(preview.ladder.ladder.source);
    expect(preview.ladder.projectedCapDay).toBeLessThanOrEqual(180 * LADDER_CAP_TARGET_FRACTION);
    expect(pinned.gates.find((g) => g.contentKind === "action" && g.contentKey === "chat_post")?.minLevel).toBe(3);

    // The operator override is pinned verbatim.
    const id2 = `w4r-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id: id2, name: "Overridden", seed: "s", sectorCount: 60, maxPlayers: 20, durationDays: 180, ladderDivisor: 50 });
    const overridden = await getProgressionConfig(db, id2);
    expect(overridden.curve.divisor).toBe(50);
    expect(overridden.ladder?.source).toBe("override");
  });

  it("trade XP is realised profit ÷ 250 on the sell leg only; gates and epics read the pin", async () => {
    const w = await world(true);
    const before = (await db.select().from(players).where(eq(players.id, w.playerId)))[0]!.xp;
    const buy = await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 20 });
    expect(buy.player.xp).toBe(before); // the buy leg pays nothing
    const sell = await w.caller.trade.sell({ portId: w.standard.id, commodity: "organics", units: 20 });
    expect(sell.player.xp - buy.player.xp).toBe(Math.floor(Math.max(0, sell.profit!) / 250));

    // Same-port round trip: buy and dump at one port realises a loss → 0 XP.
    const loop = await w.caller.trade.buy({ portId: w.standard.id, commodity: "equipment", units: 5 });
    const dump = await w.caller.trade.sell({ portId: w.standard.id, commodity: "equipment", units: 5 });
    expect(dump.profit!).toBeLessThan(0);
    expect(dump.player.xp).toBe(loop.player.xp);

    const tech = await w.caller.ship.techhub();
    expect(tech.modules.find((m) => m.key === "cargo_compressors")!.minLevel).toBe(9);
    expect(tech.modules.find((m) => m.key === "stealth_plating")!.minLevel).toBe(35);
    expect((await w.caller.hails.list()).minLevel).toBe(3);

    // Epics: ×6 for a 180-day season; PvP rungs by live population (1 active
    // captain here → the 0.1 floor).
    expect(await activeCaptainCount(db, w.id)).toBe(1);
    const goals = await w.caller.goals.list();
    const fed = goals.epicGoals.find((g) => g.id === "epic-federation-service")!;
    expect(fed.requirements[0]).toMatchObject({ target: 5, label: "Redeem 5 Federation bounty claims" });
    expect(fed.requirements[1]!.target).toBe(2_500); // standing floors never scale
    const merchant = goals.epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(merchant.requirements[0]!.target).toBe(24_000);
  });
});

describe("#491 mid-season switch to profit trade XP (the AstraPrime paste)", () => {
  it("lots with a recorded basis pay profit XP; lots with no basis (avgCost 0) pay none — never XP on the whole sale", async () => {
    const w = await world(false);
    // Bought under the volume rule: the port buy records a real basis.
    const buy = await w.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 20 });
    // A pre-basis lot (pre-0040 cargo / volume-mode NPC-trader buy / loot).
    const shipId = (await db.select({ id: ships.id }).from(ships).where(eq(ships.playerId, w.playerId)))[0]!.id;
    await db.insert(shipCargo).values({ shipId, commodity: "fuel", units: 20, contraband: false, avgCost: 0 });

    // THE paste: the galaxy row = the global row + tradeXpMode "profit".
    const stored = await getProgressionConfig(db, w.id);
    expect(stored.tradeXpMode).toBeUndefined();
    await setGameConfig(db, {
      scope: `galaxy:${w.id}`,
      key: "progression",
      value: { ...stored, tradeXpMode: "profit" },
      updatedBy: "w6-test",
    });
    expect((await getProgressionConfig(db, w.id)).tradeXpMode).toBe("profit");

    const sell = await w.caller.trade.sell({ portId: w.standard.id, commodity: "organics", units: 20 });
    expect(sell.profit!).toBeGreaterThan(0);
    expect(sell.player.xp - buy.player.xp).toBe(Math.floor(sell.profit! / 250));

    // Unknown basis: profit reads as the whole proceeds, but earns NO XP.
    const fuel = await w.caller.trade.sell({ portId: w.agri.id, commodity: "fuel", units: 20 });
    expect(fuel.costBasis).toBe(0);
    expect(fuel.profit).toBe(fuel.totals.total);
    expect(fuel.player.xp).toBe(sell.player.xp);
  });
});

describe("#388 measured pace", () => {
  it("medians XP/turn and turns/day over the latest season with a week of telemetry", async () => {
    // Far-future days so this synthetic season is the latest source no matter
    // what else the shared test DB holds; `now` is the day after it.
    const id = `w4r-pace-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
    const base = Date.UTC(2200, 0, 1) + Math.floor(Math.random() * 10_000) * 86_400_000;
    const day = (n: number) => new Date(base + n * 86_400_000);
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const roster = [
      { xpPerDay: 600, actionsPerDay: 100 }, // 6 xp/turn
      { xpPerDay: 400, actionsPerDay: 50 }, // 8 xp/turn
      { xpPerDay: 300, actionsPerDay: 100 }, // 3 xp/turn
    ];
    for (const [i, r] of roster.entries()) {
      const playerId = randomUUID();
      const userId = `w4r-pace-u-${i}-${id}`;
      await db.insert(users).values({ id: userId });
      await db.insert(players).values({
        id: playerId,
        userId,
        galaxyId: id,
        handle: `pace${i}${id.slice(-6)}`,
        joinedAt: day(0),
      });
      for (let d = 0; d < 10; d++) {
        await db.insert(xpDaily).values({ galaxyId: id, playerId, day: iso(day(d)), source: "trade", gained: r.xpPerDay, awards: 1 });
        await db.insert(gameLog).values(
          Array.from({ length: r.actionsPerDay }, () => ({ userId: `u-${i}`, galaxyId: id, playerId, action: "trade.sell", at: day(d) }))
        );
      }
    }
    const pace = await measurePreviousSeasonPace(db, { now: day(10) });
    expect(pace).toEqual({ sourceGalaxyId: id, measuredPlayers: 3, medianXpPerTurn: 6, medianTurnsPerDay: 100, tradeXpShare: 1 });
  });
});
