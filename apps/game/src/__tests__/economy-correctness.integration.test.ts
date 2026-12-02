/**
 * Economy correctness — three bugs the economy playtester reproduced against
 * a real generated galaxy, plus two input gaps found alongside them.
 *
 * The cost-basis one is the most corrosive: `profit` is the most-trusted
 * number in the game, and a planet round trip turned a real LOSS into a
 * reported gain. Players plan routes off that figure.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  planets,
  players,
  portStock,
  ports,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  shipCargo,
  ships,
  tradingPosts,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG } from "@bbs/domain";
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

async function world() {
  const id = `ec-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: "Basis Rock", planetType: "terran" })
    .returning();
  const [port] = await db
    .insert(ports)
    .values({ galaxyId: id, sectorNumber: 0, name: "Test Port", archetype: "stardock" })
    .returning();
  const anchor = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!.commodities.fuel!.anchorBuy;
  await db.insert(portStock).values({
    portId: port!.id, commodity: "fuel", stock: 5000, baselineStock: 5000, maxStock: 10_000,
    anchorBuy: anchor, anchorSell: Math.floor(anchor * 0.9), pressure: 0,
  });
  return { id, planet: planet!, port: port! };
}

async function enroll(galaxyId: string, credits = 5_000_000, alignment = 0) {
  const uid = `ec-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ec ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits, alignment })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

const lotOf = async (playerId: string, commodity = "fuel") => {
  const [lot] = await db
    .select({ units: shipCargo.units, avgCost: shipCargo.avgCost })
    .from(shipCargo)
    .innerJoin(ships, eq(ships.id, shipCargo.shipId))
    .where(and(eq(ships.playerId, playerId), eq(shipCargo.commodity, commodity)));
  return lot;
};

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ec-tests");
  await seedShipCatalog(db, "ec-tests");
});

describe("cost basis survives a planet round trip", () => {
  it("a deposit then withdrawal keeps what the cargo actually cost", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    // Auto-collect deposits the first production batch at claim (free, cost
    // 0). Empty storage so this round trip isolates the purchased lot; the
    // blend-with-free-production case is the next test.
    await db.update(planets).set({ storage: { fuel: 0, organics: 0, equipment: 0 }, storageCost: {} }).where(eq(planets.id, w.planet.id));

    const bought = await a.caller.trade.buy({ portId: w.port.id, commodity: "fuel", units: 20 });
    const paidPerUnit = (await lotOf(a.playerId))!.avgCost;
    expect(paidPerUnit).toBeGreaterThan(0);
    expect(bought.totals.total).toBeGreaterThan(0);

    await a.caller.planets.land({ planetId: w.planet.id });
    await a.caller.planets.storage({ planetId: w.planet.id, direction: "deposit", commodity: "fuel", units: 20 });
    // Storage now remembers what it cost — it used to be a bare quantity map.
    const [afterDeposit] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect((afterDeposit!.storageCost as Record<string, number>).fuel).toBe(paidPerUnit);

    await a.caller.planets.storage({ planetId: w.planet.id, direction: "withdraw", commodity: "fuel", units: 20 });
    const back = await lotOf(a.playerId);
    expect(back!.units).toBe(20);
    // THE bug: this used to come back as 0, so the next sale reported the
    // entire proceeds as profit on a trade that lost money.
    expect(back!.avgCost).toBe(paidPerUnit);
  });

  it("blends purchased stock with free production instead of inventing a basis", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    // 100 units of production already sitting there at zero cost.
    await db.update(planets).set({ storage: { fuel: 20, organics: 0, equipment: 0 } }).where(eq(planets.id, w.planet.id));

    await a.caller.trade.buy({ portId: w.port.id, commodity: "fuel", units: 20 });
    const paid = (await lotOf(a.playerId))!.avgCost;
    await a.caller.planets.land({ planetId: w.planet.id });
    await a.caller.planets.storage({ planetId: w.planet.id, direction: "deposit", commodity: "fuel", units: 20 });

    const [p] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    // 100 free + 100 paid = half the purchase price, the honest answer for a
    // fungible pile.
    expect((p!.storageCost as Record<string, number>).fuel).toBe(Math.round((20 * 0 + 20 * paid) / 40));
  });
});

describe("robbing a trading post is repeatable", () => {
  it("escalates the grudge bounty instead of 500ing on the second attempt", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    const thief = await enroll(w.id, 5_000_000, -600);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });

    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    await db.update(tradingPosts).set({ accruedCredits: 100_000 }).where(eq(tradingPosts.id, post!.id));

    const first = await thief.caller.tradingPosts.rob({ planetId: w.planet.id });
    expect(first.loot).toBe(50_000);

    // This is the one that used to be an unhandled 500, making robbery
    // one-shot per player per season.
    const second = await thief.caller.tradingPosts.rob({ planetId: w.planet.id });
    expect(second.loot).toBe(25_000);

    // One live system bounty, escalated rather than duplicated.
    const rows = await db
      .select()
      .from(bounties)
      .where(and(eq(bounties.targetPlayerId, thief.playerId), eq(bounties.source, "system")));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount).toBeGreaterThan(first.bounty);
  });
});

describe("the shipyard does not sell nothing", () => {
  it("refuses a tier that would add no capacity, and hides it from the ladder", async () => {
    const w = await world();
    const a = await enroll(w.id);
    // starter_scout has fighters 0 / torps 0 — the ladder was pure loss.
    const [ship] = await db
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    expect(ship!.classKey).toBe("starter_scout");

    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits;
    await expect(
      a.caller.ship.upgrade({ stat: "fighters" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const after = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits;
    expect(after).toBe(before);

    // And the shipyard never advertises those rungs.
    const yard = await a.caller.ship.shipyard();
    expect(yard.upgrades.fighters.tiers).toHaveLength(0);
    expect(yard.upgrades.torps.tiers).toHaveLength(0);
    // Holds DO have a real gain on this hull, so that ladder still shows.
    expect(yard.upgrades.holds.tiers.length).toBeGreaterThan(0);
  });
});

describe("input gaps", () => {
  it("a non-UUID planetId is a clean 400, not a raw 500", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await expect(
      a.caller.tradingPosts.buy({ planetId: "not-a-uuid", commodity: "fuel", units: 1 })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("manual refill honours the shelf cap the client advertises", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    await a.caller.tradingPosts.build({ planetId: w.planet.id });
    await db
      .update(planets)
      .set({ storage: { fuel: 5000, organics: 0, equipment: 0 } })
      .where(eq(planets.id, w.planet.id));

    // Level 1 cap is stockCapPerLevel (200). 540 used to be accepted.
    await expect(
      a.caller.tradingPosts.refill({ planetId: w.planet.id, commodity: "fuel", units: 540 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const ok = await a.caller.tradingPosts.refill({ planetId: w.planet.id, commodity: "fuel", units: 200 });
    expect(ok.stock.fuel).toBe(200);
  });
});
