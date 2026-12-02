/**
 * Player trade at a player-built post: the shop half.
 *
 * The load-bearing test here is the LAST one — buying a unit and selling it
 * straight back to a port in the same sector must lose money. That is the
 * whole reason the price has a local floor, and it is the difference between
 * a shop and a credit printer.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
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
import { DEFAULT_MARKET_CATALOG, tradingPostAnchor } from "@bbs/domain";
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

const ANCHOR = tradingPostAnchor(DEFAULT_MARKET_CATALOG, "organics");

async function shopWorld(opts: { withPort?: boolean } = {}) {
  const id = `tps-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: "Shopworld", planetType: "terran" })
    .returning();
  let port: { id: string } | undefined;
  if (opts.withPort) {
    const [p] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: 0, name: "Local Port", archetype: "standard" })
      .returning();
    port = p!;
    // Baseline stock: the port neither starves nor drowns.
    await db.insert(portStock).values({
      portId: p!.id,
      commodity: "organics",
      stock: 500,
      baselineStock: 500,
      maxStock: 1000,
      // Match the catalog anchor: effectiveUnitPrices swings off the ROW,
      // so a mismatch here would make the price assertions meaningless.
      anchorBuy: ANCHOR,
      anchorSell: Math.floor(ANCHOR * 0.9),
      pressure: 0,
    });
  }
  return { id, planet: planet!, port };
}

async function enroll(galaxyId: string, credits = 5_000_000) {
  const uid = `tps-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Sh ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Owner claims, builds, and stocks the shelves. */
async function stockedPost(w: Awaited<ReturnType<typeof shopWorld>>, units = 200) {
  const owner = await enroll(w.id);
  await owner.caller.planets.claim({ planetId: w.planet.id });
  await owner.caller.tradingPosts.build({ planetId: w.planet.id });
  await db.update(planets).set({ storage: { organics: units, fuel: 0, equipment: 0 } }).where(eq(planets.id, w.planet.id));
  await owner.caller.tradingPosts.refill({ planetId: w.planet.id, commodity: "organics", units });
  return owner;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "tps-tests");
  await seedShipCatalog(db, "tps-tests");
});

describe("visibility — the bug that started this", () => {
  it("a post on a planet shows up in the sector view, with owner and stock state", async () => {
    const w = await shopWorld();
    const owner = await stockedPost(w);
    const visitor = await enroll(w.id);

    const { sector } = await visitor.caller.nav.sector();
    expect(sector.tradingPosts).toHaveLength(1);
    expect(sector.tradingPosts[0]).toMatchObject({
      planetId: w.planet.id,
      planetName: "Shopworld",
      level: 1,
      mine: false,
      hasStock: true,
    });
    expect(sector.tradingPosts[0]!.ownerHandle).toBeTruthy();

    // The owner's own view flags it as theirs, so the client offers manage.
    const ownerView = await owner.caller.nav.sector();
    expect(ownerView.sector.tradingPosts[0]!.mine).toBe(true);
  });

  it("reports an empty shelf honestly rather than hiding the post", async () => {
    const w = await shopWorld();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    const { sector } = await owner.caller.nav.sector();
    expect(sector.tradingPosts).toHaveLength(1);
    expect(sector.tradingPosts[0]!.hasStock).toBe(false);
  });
});

describe("buying off the shelf", () => {
  it("moves credits into the owner's till and cargo into the buyer's holds", async () => {
    const w = await shopWorld();
    await stockedPost(w);
    const visitor = await enroll(w.id);

    const shelf = await visitor.caller.tradingPosts.shelf({ planetId: w.planet.id });
    expect(shelf.items).toHaveLength(1);
    expect(shelf.items[0]!.commodity).toBe("organics");
    const quoted = shelf.items[0]!.unitPrice;
    // No port in this sector → the plain anchor factor.
    expect(quoted).toBe(Math.floor(ANCHOR * 0.9));

    const creditsOf = async (id: string) =>
      (await db.select({ c: players.credits }).from(players).where(eq(players.id, id)))[0]!.c;
    const before = await creditsOf(visitor.playerId);
    const result = await visitor.caller.tradingPosts.buy({ planetId: w.planet.id, commodity: "organics", units: 10 });

    // The quote a captain reads IS the price they pay.
    expect(result.unitPrice).toBe(quoted);
    expect(result.total).toBe(quoted * 10);
    expect(result.player.credits).toBe(before - quoted * 10);
    expect(result.remainingStock).toBe(190);

    // Credits land in the till — the pot a robber takes half of — not the
    // owner's wallet, so the rob tension survives player trade.
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect(post!.accruedCredits).toBe(quoted * 10);

    const [lot] = await db
      .select({ units: shipCargo.units, avgCost: shipCargo.avgCost })
      .from(shipCargo)
      .innerJoin(ships, eq(ships.id, shipCargo.shipId))
      .where(and(eq(ships.playerId, visitor.playerId), eq(shipCargo.commodity, "organics")));
    expect(lot!.units).toBe(10);
    // Cost basis is the TRUE acquisition price, so the profit readout on the
    // next sale tells the truth.
    expect(lot!.avgCost).toBe(quoted);
  });

  it("refuses more than the shelves hold, and leaves the post untouched", async () => {
    const w = await shopWorld();
    await stockedPost(w, 5);
    const visitor = await enroll(w.id);
    await expect(
      visitor.caller.tradingPosts.buy({ planetId: w.planet.id, commodity: "organics", units: 50 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect((post!.stock as Record<string, number>).organics).toBe(5);
    expect(post!.accruedCredits).toBe(0);
  });

  it("refuses a buyer who cannot pay, without moving stock", async () => {
    const w = await shopWorld();
    await stockedPost(w);
    const visitor = await enroll(w.id, 10);
    await expect(
      visitor.caller.tradingPosts.buy({ planetId: w.planet.id, commodity: "organics", units: 10 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect((post!.stock as Record<string, number>).organics).toBe(200);
  });

  it("refuses the owner — collecting the till is the owner's path", async () => {
    const w = await shopWorld();
    const owner = await stockedPost(w);
    await expect(
      owner.caller.tradingPosts.buy({ planetId: w.planet.id, commodity: "organics", units: 1 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses a captain who is not in the sector", async () => {
    const w = await shopWorld();
    await stockedPost(w);
    const visitor = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 99 }).where(eq(players.id, visitor.playerId));
    await expect(
      visitor.caller.tradingPosts.buy({ planetId: w.planet.id, commodity: "organics", units: 1 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("THE guard: a post and a port in one sector is not a printer", () => {
  it("prices above what the co-located port pays, so an instant flip loses money", async () => {
    const w = await shopWorld({ withPort: true });
    await stockedPost(w);
    const visitor = await enroll(w.id);

    const shelf = await visitor.caller.tradingPosts.shelf({ planetId: w.planet.id });
    const postPrice = shelf.items[0]!.unitPrice;
    const portCharges = shelf.items[0]!.localPortPrice!;

    // The point of the feature: still the cheaper shelf than the port here.
    expect(postPrice).toBeLessThan(portCharges);

    // Buy at the post, sell straight back to the port in the same sector.
    await visitor.caller.tradingPosts.buy({ planetId: w.planet.id, commodity: "organics", units: 10 });
    const beforeSale = (await db.select({ c: players.credits }).from(players).where(eq(players.id, visitor.playerId)))[0]!.c;
    const [port] = await db
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 0)));
    const sale = await visitor.caller.trade.sell({ portId: port!.id, commodity: "organics", units: 10 });

    // The round trip must LOSE. This is the invariant the local floor buys.
    const proceeds = sale.player.credits - beforeSale;
    expect(proceeds).toBeLessThan(postPrice * 10);
  });

  it("a starving local port raises the shelf price instead of handing goods over cheap", async () => {
    const w = await shopWorld({ withPort: true });
    await stockedPost(w);
    const visitor = await enroll(w.id);

    const baseline = (await visitor.caller.tradingPosts.shelf({ planetId: w.planet.id })).items[0]!.unitPrice;
    // Drain the port: it now pays a premium for organics.
    await db
      .update(portStock)
      .set({ stock: 0 })
      .where(eq(portStock.portId, w.port!.id));
    const starved = (await visitor.caller.tradingPosts.shelf({ planetId: w.planet.id })).items[0]!.unitPrice;

    expect(starved).toBeGreaterThan(baseline);
  });
});
