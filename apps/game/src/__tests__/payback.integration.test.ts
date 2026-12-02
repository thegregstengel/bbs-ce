/**
 * W2 payback on screen over real Postgres: #353 planets.info `payback`
 * (every build button, owner/corp only) and the shipyard's hold route value;
 * #362 capture.status `pnl` (levy, upkeep, observed tax skim, break-even).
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
  portStakes,
  portStock,
  seasons,
  sectors,
  seedCaptureConfig,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  heldPortTaxSkim,
  heldPortTickNet,
  initialPortStock,
  projectStructurePayback,
  seededRng,
  splitPortLevy,
  tradingPostAnchor,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPort } from "../repos/capture.js";
import { getPlanetConfig } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const C = DEFAULT_CAPTURE_CONFIG;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `pb-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Book Port", archetype: "standard" }).returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "PB World", planetType: "terran" }).returning();
  return { id, port: port!, planet: planet! };
}

async function enroll(galaxyId: string, credits = 1_000_000) {
  const uid = `pb-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pb ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits, alignment: 0 }).where(eq(players.id, player.id));
  await db
    .update(ships)
    .set({ fighters: 5_000, shields: 5_000, torps: 500 })
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  return { caller, playerId: player.id };
}

async function breakGarrison(portId: string, playerId: string) {
  const base = Date.now();
  for (let i = 0; i < 20; i++) {
    const r = await attackPort(db, {
      playerId,
      portId,
      config: C,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: seededRng(i + 10),
      now: new Date(base + i * (C.attackCooldownMs + 1000)),
    });
    if (r.capturable) return r;
    if (!r.won) await db.update(ships).set({ fighters: 5000, shields: 5000, hull: 5000 }).where(eq(ships.playerId, playerId));
  }
  throw new Error("garrison never broke");
}

async function stockValue(portId: string): Promise<number> {
  const rows = await db.select().from(portStock).where(eq(portStock.portId, portId));
  return rows.reduce((s, r) => s + r.stock * r.anchorBuy, 0);
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "pb-tests");
  await seedShipCatalog(db, "pb-tests");
  await seedCaptureConfig(db, "pb-tests");
});

describe("#362 holder P&L on the port screen", () => {
  it("levy/upkeep per day from the tick's books; tax skim measured from real trades; outsiders see no takings", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await breakGarrison(w.port.id, a.playerId);
    await a.caller.corps.create({ name: `Pnl ${randomUUID().slice(0, 4)}` });
    await a.caller.capture.capture({ portId: w.port.id });

    const b = await enroll(w.id);
    const t1 = await b.caller.trade.buy({ portId: w.port.id, commodity: "fuel", units: 5 });
    const t2 = await b.caller.trade.buy({ portId: w.port.id, commodity: "fuel", units: 5 });

    const status = await a.caller.capture.status({ portId: w.port.id });
    const books = heldPortTickNet(C, await stockValue(w.port.id));
    expect(status.pnl.perTick).toEqual(books);
    expect(status.pnl.ticksPerDay).toBe(6);
    expect(status.pnl.perDay.levy).toBe(books.levy * 6);
    expect(status.pnl.perDay.upkeep).toBe(books.upkeep * 6);
    const skim = heldPortTaxSkim(C, t1.totals.tax) + heldPortTaxSkim(C, t2.totals.tax);
    expect(skim).toBeGreaterThan(0);
    expect(status.pnl.trades).toBe(2);
    expect(status.pnl.perDay.taxSkim).toBe(skim);
    expect(status.pnl.perDay.stakeDividends).toBe(0);
    expect(status.pnl.perDay.net).toBe(books.levy * 6 - books.upkeep * 6 + skim);
    expect(status.pnl.breakEvenTradesPerDay).toBe(books.net >= 0 ? 0 : Math.ceil((-books.net * 6) / Math.round(skim / 2)));

    // #364: a lawful silent partner takes their slice of the levy first —
    // the holder's P&L shows only what the tick would leave them.
    await db.insert(portStakes).values({ galaxyId: w.id, portId: w.port.id, playerId: b.playerId, price: 1, shareBp: 1_000 });
    const staked = await a.caller.capture.status({ portId: w.port.id });
    const split = splitPortLevy(books.levy, [0.1]);
    expect(staked.pnl.perDay.holderLevy).toBe(split.holder * 6);
    expect(staked.pnl.perDay.stakeDividends).toBe(split.dividends[0]! * 6);
    expect(staked.pnl.perDay.net).toBe(split.holder * 6 - books.upkeep * 6 + skim);

    const outsider = await b.caller.capture.status({ portId: w.port.id });
    expect(outsider.pnl.perDay.taxSkim).toBeNull();
    expect(outsider.pnl.trades).toBeNull();
    expect(outsider.pnl.perDay.levy).toBe(books.levy * 6);
  });
});

describe("#353 payback on every planet build button", () => {
  it("owner sees each structure's projection from the tick's functions; strangers see none", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    const info = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(info.payback).toBeTruthy();
    const payback = info.payback!;
    const values = {
      fuel: tradingPostAnchor(DEFAULT_MARKET_CATALOG, "fuel"),
      organics: tradingPostAnchor(DEFAULT_MARKET_CATALOG, "organics"),
      equipment: tradingPostAnchor(DEFAULT_MARKET_CATALOG, "equipment"),
    };
    expect(payback.unitValues).toEqual(values);
    const [row] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    // The galaxy's live planet_config (a stored row wins over the code default).
    const config = await getPlanetConfig(db, w.id);
    const expected = projectStructurePayback(
      config,
      { structures: {}, population: row!.population, populationCap: row!.populationCap, region: "middle" },
      "factory",
      values,
      6
    );
    expect(payback.structures.factory).toEqual(expected);
    expect(Object.keys(payback.structures).sort()).toEqual(Object.keys(info.nextUpgradeCosts).sort());
    for (const [key, p] of Object.entries(payback.structures)) expect(p.cost).toBe(info.nextUpgradeCosts[key]);
    expect(payback.structures.shield!.kind).toBe("defense");
    expect(payback.structures.warehouse!.kind).toBe("capacity");
    // Trading post build: 75k, sells into the local port.
    expect(payback.tradingPost).toMatchObject({ toLevel: 1, cost: 75_000 });
    expect(payback.tradingPost!.deltaCreditsPerDay).toBeGreaterThan(0);
    expect(payback.incomePerDay.total).toBe(payback.incomePerDay.dividend + payback.incomePerDay.storedValue);

    const stranger = await enroll(w.id);
    const seen = await stranger.caller.planets.info({ planetId: w.planet.id });
    expect(seen.payback).toBeNull();
  });
});

describe("#353 hull purchase: +N holds ≈ +X credits/turn", () => {
  it("each hull for sale carries its holds vs the active ship and a route estimate", async () => {
    const w = await world();
    // A shipyard: switch the port to a stardock in a fresh sector-0 galaxy.
    const [yard] = await db
      .insert(ports)
      .values({ galaxyId: w.id, sectorNumber: 0, name: "Yard", archetype: "stardock" })
      .returning();
    const stardock = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock");
    if (stardock) {
      await db.insert(portStock).values(initialPortStock(stardock, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: yard!.id, ...r })));
    }
    const a = await enroll(w.id);
    const yardView = await a.caller.ship.shipyard();
    const forSale = yardView.hulls.filter((h) => !h.epic);
    expect(forSale.length).toBeGreaterThan(0);
    // Two ports in reach → the planner finds a run, so every hull is priced.
    expect(forSale.every((h) => h.routeValue)).toBe(true);
    const bigger = forSale.filter((h) => h.routeValue!.holdsDelta > 0);
    expect(bigger.length).toBeGreaterThan(0);
    for (const h of bigger) expect(h.routeValue!.creditsPerTurnDelta).toBeGreaterThanOrEqual(0);
    for (const h of forSale) {
      if (!h.routeValue) continue;
      expect(h.routeValue.holds).toBe(h.swap!.tradeIn.cargo.capacity);
      expect(h.routeValue.creditsPerTurn - h.routeValue.creditsPerTurnDelta).toBe(forSale[0]!.routeValue!.creditsPerTurn - forSale[0]!.routeValue!.creditsPerTurnDelta);
    }
  });
});
