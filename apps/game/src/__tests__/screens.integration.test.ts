/**
 * S2 anchor queries — the composite screen hydrators + leaderboards.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  outboxEvents,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, commodityVolumes, initialPortStock } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { getMarketCatalog, getSmugglingConfig } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function screenWorld() {
  const id = `scr-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Screen Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "Screenworld", planetType: "terran" }).returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, stats: Record<string, number> = {}) {
  const uid = `scr-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Scr ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 500_000, ...(Object.keys(stats).length ? { stats } : {}) })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "scr-tests");
  await seedShipCatalog(db, "scr-tests");
});

describe("screen hydrators", () => {
  it("ship screen: player + garage + sector + owned planets in one round trip", async () => {
    const w = await screenWorld();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });

    const screen = await a.caller.screens.ship();
    expect(screen.player.handle).toContain("Scr");
    expect(screen.ships).toHaveLength(1);
    expect(screen.ships[0]).toMatchObject({ classKey: "starter_scout", active: true });
    expect(screen.ships[0]!.maxStats).toBeTruthy();
    expect(screen.sector.number).toBe(0);
    expect(screen.planets).toHaveLength(1);
    expect(screen.faction.tier).toBe("True Neutral");
  });

  it("ship screen: cargoVolumes IS domain commodityVolumes(market, contraband) — clients carry no volume table", async () => {
    const w = await screenWorld();
    const a = await enroll(w.id);
    const screen = await a.caller.screens.ship();
    const [market, { contraband }] = await Promise.all([getMarketCatalog(db, w.id), getSmugglingConfig(db, w.id)]);
    expect(screen.cargoVolumes).toEqual(commodityVolumes(market, contraband));
    // Every catalog commodity at its own volumePerUnit; equipment is the
    // heavy one in the default catalog, and contraband weighs what its
    // mapped commodity weighs.
    for (const c of market.commodities) expect(screen.cargoVolumes[c.key]).toBe(c.volumePerUnit);
    for (const row of contraband?.rows ?? []) expect(screen.cargoVolumes[row.key]).toBe(screen.cargoVolumes[row.mapsTo]);
  });

  it("port screen: local ports with services + live quotes", async () => {
    const w = await screenWorld();
    const a = await enroll(w.id);
    const screen = await a.caller.screens.port();
    expect(screen.ports).toHaveLength(1);
    expect(screen.ports[0]!.services).toContain("trading");
    const fuel = screen.ports[0]!.quotes.find(
      (q: { commodity: string; sells: boolean; buyPrice: number; sellPrice: number }) => q.commodity === "fuel"
    );
    expect(fuel!.buyPrice).toBeGreaterThan(0);
    // Quotes carry per-commodity mode + both quote sides (trade-screen contract).
    expect(fuel!.sells).toBe(true);
    expect(fuel!.sellPrice).toBeGreaterThan(0);
  });

  it("feed screen: public galaxy stories reach everyone; the private channel stays own (v2.0.4: PlanetClaimed is public)", async () => {
    const w = await screenWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id }); // PUBLIC PlanetClaimed (playerId null)
    // A private-channel row for A only.
    await db.insert(outboxEvents).values({ galaxyId: w.id, playerId: a.playerId, eventType: "CombatResolved", payload: {} });

    const feedA = await a.caller.screens.feed();
    expect(feedA.events.some((e: { eventType: string }) => e.eventType === "PlanetClaimed")).toBe(true); // public
    expect(feedA.events.some((e: { eventType: string }) => e.eventType === "CombatResolved")).toBe(true); // own channel

    const feedB = await b.caller.screens.feed();
    expect(feedB.events.some((e: { eventType: string }) => e.eventType === "PlanetClaimed")).toBe(true); // public = everyone
    expect(feedB.events.some((e: { eventType: string }) => e.eventType === "CombatResolved")).toBe(false); // not B's channel
  });
});

describe("leaderboards", () => {
  it("categories rank by their stat; overall = xp with credit tiebreak; smuggler reads contrabandSold", async () => {
    const w = await screenWorld();
    const trader = await enroll(w.id, { tradesCompleted: 40 });
    const killer = await enroll(w.id, { kills: 9 });
    const mule = await enroll(w.id, { contrabandSold: 120 });

    const combat = await trader.caller.screens.leaderboard({ category: "combat", limit: 10 });
    expect(combat.players[0]!.playerId).toBe(killer.playerId);

    const trade = await trader.caller.screens.leaderboard({ category: "trade", limit: 10 });
    expect(trade.players[0]!.playerId).toBe(trader.playerId);

    const smuggler = await trader.caller.screens.leaderboard({ category: "smuggler", limit: 10 });
    expect(smuggler.players[0]!.playerId).toBe(mule.playerId);
    expect(smuggler.players[0]!.score).toBe(120);

    const overall = await trader.caller.screens.leaderboard({ category: "overall", limit: 10 });
    expect(overall.players.length).toBe(3); // all level-50 fixtures tie on xp; tiebreak orders them
  });
});
