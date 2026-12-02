/**
 * Starport shops (walkthrough items 20/24 + §16 defense contracts) — real
 * router over real Postgres.
 *
 * Fixture: sector 0 = Merchant Exchange (shipyard/recruitment/defense) + an
 * unclaimed planet; sector 1 = standard trading port (none of the shop
 * services); sector 2 = Pirate Haven (shipyard/recruitment but deliberately
 * NO defense — pirates don't sell law).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  corps,
  corpMembers,
  deployables,
  galaxies,
  gameConfig,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedProgressionConfig,
  seedShipCatalog,
  seedSmugglingConfig,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_DEFENSE_CONTRACT_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_ORDNANCE_CATALOG,
  DEFAULT_SHIP_CATALOG,
  initialPortStock,
  maxStatsFor,
  normalizeTech,
} from "@bbs/domain";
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

async function shopsWorld() {
  const id = `shop-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 3,
    seed: "s",
    pvpEnabled: true,
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const, territory: "unincorporated" as const }))
  );
  const links = [];
  for (let n = 0; n < 2; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
  await db.insert(sectorLinks).values(links);
  const mk = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: archetype.name, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  await mk("merchant_exchange", 0);
  await mk("standard", 1);
  await mk("pirate_haven", 2);
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: "Colony World", planetType: "terran" })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, opts: { credits?: number; sector?: number } = {}) {
  const uid = `shop-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Shp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: opts.credits ?? 10_000_000, ...(opts.sector !== undefined ? { sectorNumber: opts.sector } : {}) })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function getShip(playerId: string) {
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)))
    .limit(1);
  return ship!;
}

async function getPlayer(playerId: string) {
  const [row] = await db.select().from(players).where(eq(players.id, playerId)).limit(1);
  return row!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "shop-tests");
  await seedShipCatalog(db, "shop-tests");
  await seedOrdnanceCatalog(db, "shop-tests");
  await seedNpcTables(db, "shop-tests");
  await seedPlanetConfig(db, "shop-tests");
  await seedItemsCatalog(db, "shop-tests");
  await seedSmugglingConfig(db, "shop-tests");
  await seedProgressionConfig(db, "shop-tests");
});

// ---------------------------------------------------------------------------
// Item 20 — fighter & torpedo restock bays
// ---------------------------------------------------------------------------

describe("ship.restock", () => {
  it("clamps at maxStatsFor ceilings INCLUDING purchased stat tiers, prices from the catalog", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    await a.caller.ship.buy({ classKey: "frontier_scout" }); // balanced t1: 23 fighters / 12 torps base
    await a.caller.ship.upgrade({ stat: "fighters" }); // tier 1 — the ceiling must include it
    // Fly hard: everything expended.
    await db.update(ships).set({ fighters: 0, torps: 0 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    const ship = await getShip(a.playerId);
    const shipClass = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "frontier_scout")!;
    const max = maxStatsFor(shipClass, normalizeTech(ship.upgrades));
    expect(max.fighters).toBeGreaterThan(shipClass.baseStats.fighters); // tier really counted

    const before = await getPlayer(a.playerId);
    const r = await a.caller.ship.restock({ fighters: 99_999, torps: 99_999 });
    expect(r.bought).toEqual({ fighters: max.fighters, torps: max.torps });
    expect(r.prices).toEqual({ perFighter: 75, perTorp: 150 });
    expect(r.cost).toBe(max.fighters * 75 + max.torps * 150);
    expect(r.ship.fighters).toBe(max.fighters);
    expect(r.ship.torps).toBe(max.torps);
    expect(r.player.credits).toBe(before.credits - r.cost);

    // Fully loaded: nothing to buy.
    await expect(a.caller.ship.restock({ fighters: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("capacity"),
    });
  });

  it("partial restock buys exactly what was asked when room remains", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    await a.caller.ship.buy({ classKey: "frontier_scout" });
    await db.update(ships).set({ fighters: 3, torps: 2 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    const r = await a.caller.ship.restock({ fighters: 5, torps: 4 });
    expect(r.bought).toEqual({ fighters: 5, torps: 4 });
    expect(r.cost).toBe(5 * 75 + 4 * 150);
    expect(r.ship.fighters).toBe(8);
    expect(r.ship.torps).toBe(6);
  });

  it("is WALLET-ONLY: a rich bank buys nothing", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    await a.caller.ship.buy({ classKey: "frontier_scout" });
    await db.update(ships).set({ fighters: 0, torps: 0 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(players).set({ credits: 10, bankCredits: 10_000_000 }).where(eq(players.id, a.playerId));

    await expect(a.caller.ship.restock({ fighters: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("on hand"),
    });
    const ship = await getShip(a.playerId);
    expect(ship.fighters).toBe(0);
    const after = await getPlayer(a.playerId);
    expect(after.bankCredits).toBe(10_000_000); // bank NEVER auto-drawn
  });

  it("requires the shipyard service in-sector (standard trading ports sell no ordnance)", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    await a.caller.ship.buy({ classKey: "frontier_scout" });
    await db.update(ships).set({ fighters: 0 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));

    await expect(a.caller.ship.restock({ fighters: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("restock"),
    });
    // The Pirate Haven has the shipyard service too — restock works there.
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, a.playerId));
    const r = await a.caller.ship.restock({ fighters: 1 });
    expect(r.bought.fighters).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Item 24 — workers recruitment + colonize
// ---------------------------------------------------------------------------

describe("workers (mining_workers item + planets.colonize)", () => {
  it("hires at recruitment starports and deploys 1-for-1 capped at populationCap (excess stays aboard)", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id }); // startPopulation 50, cap 500

    const bought = await a.caller.items.buy({ key: "mining_workers", quantity: 100 });
    expect(bought.cost).toBe(30_000); // 300 cr each
    expect(bought.inventory.mining_workers).toBe(100);

    // Near the cap: only 20 seats left — 80 workers stay aboard.
    await db.update(planets).set({ population: 480 }).where(eq(planets.id, w.planet.id));
    const r = await a.caller.planets.colonize({ planetId: w.planet.id, workers: 100 });
    expect(r.deployed).toBe(20);
    expect(r.planet.population).toBe(500);
    expect(r.inventory.mining_workers).toBe(80);

    // Full habitat: nothing deploys.
    await expect(a.caller.planets.colonize({ planetId: w.planet.id, workers: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("capacity"),
    });
  });

  it("gates on recruitment service, in-sector presence, ownership/corp membership, and workers aboard", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });

    // No recruitment service at the standard port.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await expect(a.caller.items.buy({ key: "mining_workers", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("recruitment service"),
    });
    // Deploy requires being AT the planet.
    await db.update(players).set({ inventory: { mining_workers: 10 } }).where(eq(players.id, a.playerId));
    await expect(a.caller.planets.colonize({ planetId: w.planet.id, workers: 5 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("at the planet"),
    });
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));

    // More than aboard: rejected outright (the cap clamp is only for habitat room).
    await expect(a.caller.planets.colonize({ planetId: w.planet.id, workers: 11 })).rejects.toMatchObject({
      message: expect.stringContaining("aboard"),
    });

    // Stranger: rejected. Corp-mate: allowed.
    const stranger = await enroll(w.id);
    await db.update(players).set({ inventory: { mining_workers: 10 } }).where(eq(players.id, stranger.playerId));
    await expect(stranger.caller.planets.colonize({ planetId: w.planet.id, workers: 5 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const [corp] = await db
      .insert(corps)
      .values({ galaxyId: w.id, name: `Corp ${randomUUID().slice(0, 6)}`, leaderPlayerId: a.playerId, foundedByPlayerId: a.playerId })
      .returning();
    await db.insert(corpMembers).values([
      { corpId: corp!.id, playerId: a.playerId, role: "leader" },
      { corpId: corp!.id, playerId: stranger.playerId, role: "member" },
    ]);
    await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, a.playerId));
    await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, stranger.playerId));
    const r = await stranger.caller.planets.colonize({ planetId: w.planet.id, workers: 5 });
    expect(r.deployed).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// §16 — defense contracts
// ---------------------------------------------------------------------------

describe("portServices.buyDefenseContract", () => {
  it("grants PvP immunity, wallet-only, and STACKS additively on the existing window", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    const before = await getPlayer(a.playerId);

    const first = await a.caller.portServices.buyDefenseContract();
    expect(first.cost).toBe(DEFAULT_DEFENSE_CONTRACT_CONFIG.price);
    expect(first.hours).toBe(DEFAULT_DEFENSE_CONTRACT_CONFIG.hours);
    expect(first.player.credits).toBe(before.credits - 4_000);
    const firstUntil = new Date(first.immunityUntil).getTime();
    expect(firstUntil).toBeGreaterThan(Date.now() + 1.9 * 3600_000);

    // Stack: the second contract extends the FIRST window by exactly 2h.
    const second = await a.caller.portServices.buyDefenseContract();
    expect(new Date(second.immunityUntil).getTime() - firstUntil).toBe(2 * 3600_000);
    const row = await getPlayer(a.playerId);
    expect(row.pvpImmuneUntil!.toISOString()).toBe(second.immunityUntil);

    // Wallet-only: rich bank, empty pocket → no contract.
    await db.update(players).set({ credits: 100, bankCredits: 10_000_000 }).where(eq(players.id, a.playerId));
    await expect(a.caller.portServices.buyDefenseContract()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("on hand"),
    });
  });

  it("is sold where the defense service operates — never at the Pirate Haven", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id, { sector: 2 }); // Pirate Haven
    await expect(a.caller.portServices.buyDefenseContract()).rejects.toMatchObject({
      message: expect.stringContaining("defense service"),
    });
    const b = await enroll(w.id, { sector: 1 }); // standard port
    await expect(b.caller.portServices.buyDefenseContract()).rejects.toMatchObject({
      message: expect.stringContaining("defense service"),
    });
  });

  it("blocks attacks BOTH directions while immune", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    for (const p of [a, b]) {
      await db.update(ships).set({ fighters: 50, shields: 100 }).where(and(eq(ships.playerId, p.playerId), eq(ships.active, true)));
    }
    await a.caller.portServices.buyDefenseContract();

    // The immune player cannot attack…
    await expect(a.caller.combat.initiate({ targetPlayerId: b.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("immunity"),
    });
    // …and cannot be attacked.
    await expect(b.caller.combat.initiate({ targetPlayerId: a.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("immunity"),
    });
  });

  it("voiding ends immunity now, anywhere, no refund — and the wire shows it both ways (#412)", async () => {
    const w = await shopsWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    for (const p of [a, b]) {
      await db.update(ships).set({ fighters: 50, shields: 100 }).where(and(eq(ships.playerId, p.playerId), eq(ships.active, true)));
    }
    // Nothing to void yet.
    await expect(a.caller.portServices.voidDefenseContract()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const bought = await a.caller.portServices.buyDefenseContract();
    expect(bought.player.pvpImmuneUntil).toBe(bought.immunityUntil);
    expect((await a.caller.player.me()).enrollment!.player.pvpImmuneUntil).toBe(bought.immunityUntil);
    const paid = (await getPlayer(a.playerId)).credits;

    // Void away from any port: immunity gone, no refund.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, b.playerId));
    const voided = await a.caller.portServices.voidDefenseContract();
    expect(voided.player.pvpImmuneUntil).toBeNull();
    const row = await getPlayer(a.playerId);
    expect(row.pvpImmuneUntil).toBeNull();
    expect(row.credits).toBe(paid);
    expect((await a.caller.player.me()).enrollment!.player.pvpImmuneUntil).toBeNull();

    // The immunity gate no longer stops the attack.
    const attempt = await a.caller.combat.initiate({ targetPlayerId: b.playerId }).then(
      () => "resolved",
      (err: { message: string }) => err.message
    );
    expect(attempt).not.toContain("immunity");
  });

  it("mines skip immune entrants (ordnance exemption holds for purchased immunity)", async () => {
    const w = await shopsWorld();
    // Deterministic mines: galaxy-scoped override with 100% trigger chance.
    await db.insert(gameConfig).values({
      scope: `galaxy:${w.id}`,
      key: "ordnance",
      value: { ...DEFAULT_ORDNANCE_CATALOG, mineTriggerChance: 1 },
      updatedBy: "shop-tests",
    });
    const miner = await enroll(w.id);
    await db.insert(deployables).values({
      galaxyId: w.id,
      sectorNumber: 1,
      ownerPlayerId: miner.playerId,
      kind: "mines",
      quantity: 3,
    });

    // Control: an unprotected entrant trips the field.
    const victim = await enroll(w.id);
    const hit = await victim.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(hit.encounter?.minesTriggered ?? 0).toBeGreaterThan(0);

    // Under contract: the field stays silent.
    const insured = await enroll(w.id);
    await insured.caller.portServices.buyDefenseContract();
    const pass = await insured.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(pass.encounter).toBeNull();
  });
});
