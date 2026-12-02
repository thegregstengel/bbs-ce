/**
 * Smuggling module — spec v1.0 golden tests (§7) over real Postgres.
 * Seeded RNG through the repo layer for the probabilistic paths.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  npcs,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedNpcTables,
  seedShipCatalog,
  seedSmugglingConfig,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CONTRABAND_CATALOG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_SMUGGLING_CONFIG,
  DEFAULT_NPC_TABLES,
  cleanScanAlignment,
  initialPortStock,
  patrolScanChance,
  validateSmugglingEconomy,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { buyContraband, quoteContraband, sellContraband, runPatrolScan } from "../repos/smuggling.js";
import { getMarketCatalog } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

const FENCES = DEFAULT_MARKET_CATALOG.archetypes.filter((a) => a.services.includes("blackmarket")).map((a) => a.key);

async function smugglingWorld() {
  const id = `smg-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "outer" as const },   // fence sector
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "fed_core" as const }, // hot market
    { galaxyId: id, number: 2, gridX: 2, gridY: 0, region: "fed_core" as const }, // empty (no port)
  ]);
  const mk = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: sector, name: `${archetypeKey}-${sector}`, archetype: archetypeKey }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  await mk("blackmarket", 0);
  await mk("standard", 1);
  return { id };
}

async function enroll(galaxyId: string, sector = 0, credits = 100_000) {
  const uid = `smg-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Smg ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits, sectorNumber: sector }).where(eq(players.id, player.id));
  await db.update(ships).set({ holds: 200 }).where(eq(ships.playerId, player.id)); // room for test lots
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "smg-tests");
  await seedShipCatalog(db, "smg-tests");
  await seedNpcTables(db, "smg-tests");
  await seedItemsCatalog(db, "smg-tests");
  await seedSmugglingConfig(db, "smg-tests");
});

describe("§7.1 the career invariant", () => {
  it("default catalog beats the honest benchmark everywhere; a nerfed catalog fails to validate", () => {
    expect(validateSmugglingEconomy(DEFAULT_CONTRABAND_CATALOG, DEFAULT_SMUGGLING_CONFIG, DEFAULT_MARKET_CATALOG)).toEqual([]);
    const nerfed = {
      rows: [{ ...DEFAULT_CONTRABAND_CATALOG.rows[0]!, buyFactor: 5, sellMultiplier: 1.0 }],
    };
    const errors = validateSmugglingEconomy(nerfed, DEFAULT_SMUGGLING_CONFIG, DEFAULT_MARKET_CATALOG);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("the career must pay");
  });
});

describe("buy + fence sale", () => {
  it("buys only at fences (1 turn, flagged lot); fence sales pay flat and never detect", async () => {
    const w = await smugglingWorld();
    const a = await enroll(w.id);
    const market = await getMarketCatalog(db, w.id);

    // Market-priced shelf (ruling 2026-09-22): the quote's buy price is THE
    // price the buy settles at, and the lot records it as its cost basis.
    const player0 = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const quote = await quoteContraband(db, player0, {
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG, shipCatalog: DEFAULT_SHIP_CATALOG, fenceArchetypes: FENCES,
    });
    const quoted = quote.rows.find((r) => r.key === "stolen_equipment")!;
    expect(quoted.maxUnitsPerTxn).toBe(50); // #339: staples 50 per purchase
    expect(quoted.buyUnitPrice).toBeGreaterThan(0);
    const bought = await a.caller.smuggling.buy({ key: "stolen_equipment", units: 20 });
    expect(bought.cost).toBe(quoted.buyUnitPrice! * 20);
    expect(bought.player.turns).toBe(249);
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const lots = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship!.id));
    expect(lots).toEqual([
      expect.objectContaining({ commodity: "stolen_equipment", units: 20, contraband: true, avgCost: quoted.buyUnitPrice }),
    ]);

    // Honest trading can't even NAME contraband — flagged lots are unreachable.
    await expect(a.caller.trade.sell({ portId: (await db.select().from(ports).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 0))))[0]!.id, commodity: "stolen_equipment", units: 5 })).rejects.toMatchObject({
      message: expect.stringContaining("Unknown commodity"),
    });

    // Fence sale: flat ×1.2, rng irrelevant.
    const sale = await sellContraband(db, {
      playerId: a.playerId,
      key: "stolen_equipment",
      units: 20,
      catalog: DEFAULT_CONTRABAND_CATALOG,
      market,
      config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      fenceArchetypes: FENCES,
      rng: () => 0, // would ALWAYS detect if detection applied
    });
    expect(sale.detected).toBe(false);
    expect(sale.proceeds).toBe(sale.unitPrice * 20);
    // The zero-risk round trip LOSES now (#343: fence buys back at 0.7 vs a
    // 0.8 shelf) — it was ~1.5x, and ~8x before 2026-09-22.
    const roundTrip = sale.proceeds / bought.cost;
    expect(roundTrip).toBeLessThan(1);
    expect(roundTrip).toBeGreaterThan(0.8);

    // No fence in an empty sector.
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, a.playerId));
    await expect(a.caller.smuggling.buy({ key: "black_tech", units: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("fence"),
    });
  });

  it("trade.port surfaces the region's sale-scan floor (the client's pre-sale warning)", async () => {
    const w = await smugglingWorld();
    const a = await enroll(w.id, 1); // fed_core sector — the hottest floor
    const [port] = await db.select().from(ports).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 1)));
    const info = await a.caller.trade.port({ portId: port!.id });
    // DEFAULT_SMUGGLING_CONFIG fed_core saleDetection 0.22 → 22%.
    expect(info.saleScanRisk).toEqual({ scanPercent: 22 });
  });

  it("trade.port quotes the §3 sale: regional premium under detection away from fences, flat & safe at one", async () => {
    const w = await smugglingWorld();

    // Non-fence fed_core sector: premium quote under the 22% floor.
    const a = await enroll(w.id, 1);
    const [hotPort] = await db.select().from(ports).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 1)));
    const hot = await a.caller.trade.port({ portId: hotPort!.id });
    expect(hot.contraband).toMatchObject({ atFence: false, scanPercent: 22 });
    const hotRow = hot.contraband!.rows.find((r) => r.key === "stolen_equipment")!;
    expect(hotRow.unitPrice).toBeGreaterThan(0);

    // Fence sector: flat quote, zero scan — the Black Market screen's numbers.
    const b = await enroll(w.id, 0);
    const [fencePort] = await db.select().from(ports).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 0)));
    const fence = await b.caller.trade.port({ portId: fencePort!.id });
    expect(fence.contraband).toMatchObject({ atFence: true, scanPercent: 0 });
    const fenceRow = fence.contraband!.rows.find((r) => r.key === "stolen_equipment")!;
    expect(fenceRow.unitPrice).toBeGreaterThan(0);

    // The quote settles: a real sale at the quoted sector pays the quoted rate.
    await b.caller.smuggling.buy({ key: "stolen_equipment", units: 5 });
    const sale = await b.caller.smuggling.sell({ key: "stolen_equipment", units: 5 });
    expect(sale.detected).toBe(false); // fence = never detected
    expect(sale.unitPrice).toBe(fenceRow.unitPrice);
  });
});

describe("premium sale + detection (§3)", () => {
  it("clean sale pays multiplier × heat; detected sale confiscates, fines, and drops alignment — no free retry", async () => {
    const w = await smugglingWorld();
    const a = await enroll(w.id);
    const market = await getMarketCatalog(db, w.id);
    await a.caller.smuggling.buy({ key: "stolen_equipment", units: 40 });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId)); // fed_core standard port

    // rng ≡ 0.99 → above 22% fed_core detection: clean premium sale of half the lot.
    const clean = await sellContraband(db, {
      playerId: a.playerId, key: "stolen_equipment", units: 20,
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, fenceArchetypes: FENCES, rng: () => 0.99,
    });
    expect(clean.detected).toBe(false);
    // ×2.0 multiplier × ×2.0 fed_core heat (#375) = 4× the honest engine price.
    expect(clean.proceeds).toBeGreaterThan(0);

    // rng ≡ 0 → certain detection on the rest: zero payout, fine, −25 alignment.
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const busted = await sellContraband(db, {
      playerId: a.playerId, key: "stolen_equipment", units: 20,
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, fenceArchetypes: FENCES, rng: () => 0,
    });
    expect(busted.detected).toBe(true);
    expect(busted.proceeds).toBe(0);
    expect(busted.fine).toBeGreaterThanOrEqual(500);
    expect(busted.player.credits).toBe(before.credits - busted.fine);
    expect(busted.player.alignment).toBe(before.alignment - 25);
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    expect(await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship!.id))).toEqual([]); // confiscated

    // Epic ladder bookkeeping (Phantom Manifest zero-bust condition): the
    // clean sale left contrabandBusts unset; the bust counted exactly once.
    const stats = busted.player.stats as Record<string, number>;
    expect(stats.contrabandBusts).toBe(1);
    expect(stats.contrabandSold).toBe(20); // busts never count as volume
  });

  it("hidden_compartments scale sale-time detection — the quote and the roll agree (ruling 2026-09-29)", async () => {
    const w = await smugglingWorld();
    const a = await enroll(w.id);
    const market = await getMarketCatalog(db, w.id);
    await a.caller.smuggling.buy({ key: "black_tech", units: 10 });
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(ships).set({ classKey: "phantom_manifest" }).where(eq(ships.id, ship!.id));
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId)); // fed_core, 22% base

    // Phantom Manifest (60% compartments): 22% × 0.4 = 8.8% → quoted 9%.
    const [hotPort] = await db.select().from(ports).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 1)));
    const quote = await a.caller.trade.port({ portId: hotPort!.id });
    expect(quote.contraband).toMatchObject({ atFence: false, scanPercent: 9 });
    // The region floor stays the region's — it is the hull-agnostic warning.
    expect(quote.saleScanRisk).toEqual({ scanPercent: 22 });

    // rng 0.1 would bust a plain hull (0.1 < 0.22) but clears the compartments (0.1 ≥ 0.088).
    const clean = await sellContraband(db, {
      playerId: a.playerId, key: "black_tech", units: 5,
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, fenceArchetypes: FENCES, rng: () => 0.1,
    });
    expect(clean.detected).toBe(false);
    // …and still busts under the scaled rate.
    const busted = await sellContraband(db, {
      playerId: a.playerId, key: "black_tech", units: 5,
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, fenceArchetypes: FENCES, rng: () => 0.08,
    });
    expect(busted.detected).toBe(true);
  });
});

describe("patrol scans (§4/§5)", () => {
  it("counter math, device consumption, seizure, bribe, and pirate-hull invisibility", async () => {
    // Pure counter stack first.
    expect(patrolScanChance(DEFAULT_SMUGGLING_CONFIG, { goodsCloak: false, stealthPlating: false })).toBe(0.75);
    expect(patrolScanChance(DEFAULT_SMUGGLING_CONFIG, { goodsCloak: true, stealthPlating: false })).toBe(0.25);
    expect(patrolScanChance(DEFAULT_SMUGGLING_CONFIG, { goodsCloak: true, stealthPlating: true })).toBe(0.05); // floor

    const w = await smugglingWorld();
    const market = await getMarketCatalog(db, w.id);
    const mule = await enroll(w.id);
    await mule.caller.smuggling.buy({ key: "black_tech", units: 10 });
    await mule.caller.items.buy({ key: "goods_cloaking_device", quantity: 1 });

    // rng ≡ 0.3: with the device (chance 0.25) the scan MISSES — and consumes the device.
    const scanCtx = {
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, autoBribe: false, now: new Date(),
    };
    const missed = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0.3 });
    });
    expect(missed).toMatchObject({ scanned: true, caught: false, deviceConsumed: true, seizedUnits: 0 });

    // Cooldown: an immediate second scan is a no-op.
    const cooled = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0 });
    });
    expect(cooled.scanned).toBe(false);

    // Past cooldown, no device left, rng ≡ 0 → caught. autoBribe pays and keeps cargo.
    const later = new Date(Date.now() + 31 * 60_000);
    const bribed = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, now: later, player: p!, autoBribe: true, rng: () => 0 });
    });
    expect(bribed).toMatchObject({ caught: true, bribed: true, seizedUnits: 0 });
    expect(bribed.bribe).toBeGreaterThanOrEqual(500);
    const [muleShip] = await db.select().from(ships).where(and(eq(ships.playerId, mule.playerId), eq(ships.active, true)));
    expect((await db.select().from(shipCargo).where(eq(shipCargo.shipId, muleShip!.id))).length).toBe(1); // kept

    // Third scan, no bribe → seizure + fine + alignment −5.
    const evenLater = new Date(Date.now() + 62 * 60_000);
    const before = (await db.select().from(players).where(eq(players.id, mule.playerId)))[0]!;
    const seized = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, now: evenLater, player: p!, rng: () => 0 });
    });
    expect(seized).toMatchObject({ caught: true, bribed: false, seizedUnits: 10 });
    const after = (await db.select().from(players).where(eq(players.id, mule.playerId)))[0]!;
    expect(after.alignment).toBe(before.alignment - 5);
    expect((await db.select().from(shipCargo).where(eq(shipCargo.shipId, muleShip!.id))).length).toBe(0);

    // Pirate hull: contraband within 25% of holds is invisible — scan no-ops.
    const pirate = await enroll(w.id);
    const [pirateShip] = await db.select().from(ships).where(and(eq(ships.playerId, pirate.playerId), eq(ships.active, true)));
    const pirateClass = DEFAULT_SHIP_CATALOG.classes.find((c) => c.role === "smuggling")!;
    await db.update(ships).set({ classKey: pirateClass.key, holds: 100 }).where(eq(ships.id, pirateShip!.id));
    await db.insert(shipCargo).values({ shipId: pirateShip!.id, commodity: "illicit_organics", units: 20, contraband: true }); // vol 20 ≤ hidden 25
    const invisible = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, pirate.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0 });
    });
    expect(invisible.scanned).toBe(false);

    // hidden_compartments (T3 smuggling signature ability): 32 units of
    // organics volume would be SEEN by a T1 pirate hull (hidden 25) but the
    // plunder_barge hides 25% + 15% of 100 holds = 40 — scan still no-ops.
    const smuggler = await enroll(w.id);
    const [smugglerShip] = await db.select().from(ships).where(and(eq(ships.playerId, smuggler.playerId), eq(ships.active, true)));
    await db.update(ships).set({ classKey: "plunder_barge", holds: 100 }).where(eq(ships.id, smugglerShip!.id));
    await db.insert(shipCargo).values({ shipId: smugglerShip!.id, commodity: "illicit_organics", units: 32, contraband: true });
    const compartments = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, smuggler.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0 });
    });
    expect(compartments.scanned).toBe(false);
    // Over the enlarged allowance (41 > 40) the scan fires again.
    await db.update(shipCargo).set({ units: 41 }).where(eq(shipCargo.shipId, smugglerShip!.id));
    const overflow = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, smuggler.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0 });
    });
    expect(overflow.scanned).toBe(true);
  });

  it("a CLEAN hold pays alignment, stamps the cooldown, and cannot be farmed (the lawful ramp)", async () => {
    const w = await smugglingWorld();
    const market = await getMarketCatalog(db, w.id);
    const honest = await enroll(w.id); // never buys contraband
    const scanCtx = {
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, autoBribe: false, now: new Date(),
    };

    const before = (await db.select().from(players).where(eq(players.id, honest.playerId)))[0]!;
    const clear = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, honest.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0 });
    });
    expect(clear).toMatchObject({ scanned: true, caught: false, seizedUnits: 0, deviceConsumed: false });
    expect(clear.alignmentAwarded).toBe(cleanScanAlignment(DEFAULT_SMUGGLING_CONFIG));
    expect(clear.alignmentAwarded).toBe(2);

    const after = (await db.select().from(players).where(eq(players.id, honest.playerId)))[0]!;
    expect(after.alignment).toBe(before.alignment + 2);
    // The cooldown the gate reads is stamped by the clean pass — that IS the anti-farm.
    expect(typeof (after.stats as Record<string, unknown>).lastCustomsScanAt).toBe("string");

    // Second scan inside the cooldown: no scan, no alignment.
    const cooled = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, honest.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0 });
    });
    expect(cooled).toMatchObject({ scanned: false, alignmentAwarded: 0 });
    const unchanged = (await db.select().from(players).where(eq(players.id, honest.playerId)))[0]!;
    expect(unchanged.alignment).toBe(after.alignment);

    // Past the cooldown it pays again.
    const later = new Date(scanCtx.now.getTime() + (DEFAULT_SMUGGLING_CONFIG.scanCooldownMinutes + 1) * 60_000);
    const again = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, honest.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, now: later, player: p!, rng: () => 0 });
    });
    expect(again.alignmentAwarded).toBe(2);
    const twice = (await db.select().from(players).where(eq(players.id, honest.playerId)))[0]!;
    expect(twice.alignment).toBe(before.alignment + 4);
  });
});

describe("tech hub modules (§5 counters live)", () => {
  it("stealth plating stacks with the device to the 5% floor; false manifest rerolls one failed scan per day", async () => {
    const w = await smugglingWorld();
    const market = await getMarketCatalog(db, w.id);
    const mule = await enroll(w.id);
    await mule.caller.smuggling.buy({ key: "black_tech", units: 10 });
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, mule.playerId), eq(ships.active, true)));
    await db
      .update(ships)
      .set({ upgrades: { modules: { stealth_plating: true, false_manifest: true } } })
      .where(eq(ships.id, ship!.id));
    await db.update(players).set({ inventory: { goods_cloaking_device: 1 } }).where(eq(players.id, mule.playerId));

    const scanCtx = {
      catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG, autoBribe: false, now: new Date(),
    };
    // Device (−50) + plating (−30) → floor 0.05. rng 0.06 > 0.05 → MISS.
    const missed = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, player: p!, rng: () => 0.06 });
    });
    expect(missed).toMatchObject({ scanned: true, caught: false, deviceConsumed: true });

    // Past cooldown, no device: chance = 0.75−0.30 = 0.45. rng ≡ 0.4 → caught,
    // but the FALSE MANIFEST burns its daily reroll (same 0.4 → caught again = seizure? No —
    // reroll uses same rng: 0.4 < 0.45 → still caught. Use sequenced rng: first 0.4 (caught), reroll 0.9 (clear).
    const later = new Date(Date.now() + 31 * 60_000);
    const rolls = [0.4, 0.9];
    const sequenced = () => rolls.shift() ?? 0.99;
    const rerolled = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, now: later, player: p!, rng: sequenced });
    });
    expect(rerolled).toMatchObject({ scanned: true, caught: false }); // manifest saved the run

    // Same day, second failed scan: manifest spent → seizure sticks.
    const evenLater = new Date(Date.now() + 62 * 60_000);
    const seized = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
      return runPatrolScan(tx, { ...scanCtx, now: evenLater, player: p!, rng: () => 0.4 });
    });
    expect(seized.caught).toBe(true);
  });

  it("module purchase: service + level + faction gates, one per ship, combat modules feed the resolver", async () => {
    const w = await smugglingWorld();
    const a = await enroll(w.id); // level-50 fixture, alignment 0
    // smugglingWorld sector 0 has blackmarket+standard — no upgrade/research service.
    await expect(a.caller.ship.installModule({ moduleKey: "attack_systems" })).rejects.toMatchObject({
      message: expect.stringContaining("tech hub"),
    });
    const techArch = DEFAULT_MARKET_CATALOG.archetypes.find((arch) => arch.key === "tech")!;
    const [techPort] = await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 0, name: "Tech Hub", archetype: "tech" }).returning();
    await db.insert(portStock).values(initialPortStock(techArch, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: techPort!.id, ...r })));

    const bought = await a.caller.ship.installModule({ moduleKey: "attack_systems" });
    expect(bought.cost).toBe(12_000);
    await expect(a.caller.ship.installModule({ moduleKey: "attack_systems" })).rejects.toMatchObject({
      message: expect.stringContaining("already fitted"),
    });
    // Faction lock: neutral can't fit the transponder.
    await expect(a.caller.ship.installModule({ moduleKey: "patrol_transponder" })).rejects.toMatchObject({
      message: expect.stringContaining("federation"),
    });

    // The resolver reads it: +10% attack over an identical bare participant.
    const { buildPlayerParticipant, calculateAttackPower, DEFAULT_SHIP_CATALOG: cat } = await import("@bbs/domain");
    const shipClass = cat.classes.find((c) => c.key === "starter_scout")!;
    const base = { playerId: a.playerId, alignmentScore: 0, xp: 0, region: "middle" as const, shipClass, ship: { fighters: 100, shields: 50, torps: 10, hull: 100 }, credits: 0, cargo: {} };
    const hz = { nebula: false, asteroid: false, radiation: false, ionStorm: false };
    const plain = calculateAttackPower(buildPlayerParticipant(base), "middle", hz);
    const armed = calculateAttackPower(buildPlayerParticipant({ ...base, techUpgrades: { attack_systems: true } }), "middle", hz);
    expect(armed).toBeGreaterThan(plain * 1.05);
  });
});

describe("fences are docking-gated port services; dealing drops the cloak", () => {
  it("a Pirate Haven fence arrests on a syndicate warrant (buy AND sell), and fence/premium deals break the cloak", async () => {
    const w = await smugglingWorld();
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "pirate_haven")!;
    const [haven] = await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 2, name: "Haven", archetype: "pirate_haven" }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: haven!.id, ...r })));

    const a = await enroll(w.id, 2, 20_000);
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 3_000 });
    await expect(a.caller.smuggling.buy({ key: "stolen_equipment", units: 5 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("seized"),
    });
    const [arrested] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(arrested!.credits).toBe(17_000);
    expect((await db.select().from(bounties).where(eq(bounties.targetPlayerId, a.playerId)))[0]!.status).toBe("paid_off");

    // Warrant settled: the next fence buy proceeds — and drops the cloak.
    const cloak = () => db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, a.playerId));
    const cloaked = async () => (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.cloakedUntil;
    await cloak();
    await a.caller.smuggling.buy({ key: "stolen_equipment", units: 10 });
    expect(await cloaked()).toBeNull();

    // Fence sale: arrest-gated too.
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 1_000 });
    await expect(a.caller.smuggling.sell({ key: "stolen_equipment", units: 5 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await cloak();
    await a.caller.smuggling.sell({ key: "stolen_equipment", units: 5 });
    expect(await cloaked()).toBeNull();

    // Premium sale away from a fence (sector 1 standard port) also breaks it.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await cloak();
    await a.caller.smuggling.sell({ key: "stolen_equipment", units: 5 });
    expect(await cloaked()).toBeNull();
  });
});

describe("patrol seizure takes ONLY the overflow above the hidden allowance (ruling 2026-09-22)", () => {
  it("hidden allowance 40, carrying 41 → 1 unit seized, fine on 1 unit, 40 kept", async () => {
    const w = await smugglingWorld();
    const market = await getMarketCatalog(db, w.id);
    const s = await enroll(w.id);
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, s.playerId), eq(ships.active, true)));
    await db.update(ships).set({ classKey: "plunder_barge", holds: 100 }).where(eq(ships.id, ship!.id)); // hides 40
    // Recorded cost 50/unit — the patrol penalty basis (ruling 2026-09-22).
    await db.insert(shipCargo).values({ shipId: ship!.id, commodity: "illicit_organics", units: 41, contraband: true, avgCost: 50 });
    const before = (await db.select().from(players).where(eq(players.id, s.playerId)))[0]!;
    const report = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(players).where(eq(players.id, s.playerId)).for("update");
      return runPatrolScan(tx, {
        catalog: DEFAULT_CONTRABAND_CATALOG, market, config: DEFAULT_SMUGGLING_CONFIG,
        shipCatalog: DEFAULT_SHIP_CATALOG, autoBribe: false, now: new Date(), player: p!, rng: () => 0,
      });
    });
    expect(report).toMatchObject({ caught: true, bribed: false, seizedUnits: 1 });
    // Fine = 10% of what the ONE seized unit cost.
    expect(report.fine).toBe(Math.min(before.credits, Math.round(50 * DEFAULT_SMUGGLING_CONFIG.seizureFinePct)));
    const lots = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship!.id));
    expect(lots).toEqual([expect.objectContaining({ commodity: "illicit_organics", units: 40, contraband: true })]);
    expect((await db.select().from(players).where(eq(players.id, s.playerId)))[0]!.credits).toBe(before.credits - report.fine);
  });
});
