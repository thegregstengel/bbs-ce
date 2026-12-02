/**
 * #380 luxury catalog + #381 cloak tiers — over real Postgres.
 *
 * World: sector 0 = black market (+ a plain port), sector 1 = Stardock A,
 * sector 2 = Stardock B, sector 3 = a captain's own starbase.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  creditLedgerDaily,
  galaxies,
  gameConfig,
  planets,
  playerLuxuries,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedPlanetConfig,
  seedProgressionConfig,
  seedShipCatalog,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CONTRABAND_CATALOG,
  DEFAULT_ITEMS_CATALOG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_SMUGGLING_CONFIG,
  initialPortStock,
  maxStatsFor,
  normalizeTech,
  paragonXpStepOf,
  xpForLevel,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { runPatrolScan } from "../repos/smuggling.js";
import { clearConfigCache, getItemsCatalog, getMarketCatalog } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function luxuryWorld() {
  const id = `lux-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 4, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([0, 1, 2, 3].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const mk = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: `${archetype.name} ${sector}`, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  const blackmarket = await mk("blackmarket", 0);
  const stardockA = await mk("stardock", 1);
  const stardockB = await mk("stardock", 2);
  return { id, blackmarket, stardockA, stardockB };
}

const CAP_XP = xpForLevel(DEFAULT_PROGRESSION_CONFIG.curve.maxLevel!, DEFAULT_PROGRESSION_CONFIG.curve);
const LEGEND_STEP = paragonXpStepOf(DEFAULT_PROGRESSION_CONFIG);

async function enroll(galaxyId: string, opts: { alignment?: number; credits?: number; xp?: number } = {}) {
  const uid = `lux-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Lux ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: opts.xp ?? 250_000, level: 50, credits: opts.credits ?? 300_000_000, alignment: opts.alignment ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function moveTo(playerId: string, sectorNumber: number) {
  await db.update(players).set({ sectorNumber }).where(eq(players.id, playerId));
}

async function activeShip(playerId: string) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return ship!;
}

async function sinkTotal(galaxyId: string): Promise<number> {
  const rows = await db
    .select()
    .from(creditLedgerDaily)
    .where(and(eq(creditLedgerDaily.galaxyId, galaxyId), eq(creditLedgerDaily.category, "luxury_purchase")));
  return rows.reduce((s, r) => s + Number(r.amount), 0);
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "lux-tests");
  await seedShipCatalog(db, "lux-tests");
  await seedPlanetConfig(db, "lux-tests");
  await seedItemsCatalog(db, "lux-tests");
  await seedProgressionConfig(db, "lux-tests");
});

describe("luxury.catalog — storefront with server-evaluated gates", () => {
  it("lists all four items; vendor, Legend gate and credit reasons are spelled out", async () => {
    const w = await luxuryWorld();
    const a = await enroll(w.id);
    const atMarket = await a.caller.luxury.catalog();
    expect(atMarket.enabled).toBe(true);
    expect(atMarket.items.map((i) => i.key).sort()).toEqual(["forged_credentials", "full_hold_cloak", "hull_swap_bay", "module_slot"]);
    const row = (key: string) => atMarket.items.find((i) => i.key === key)!;
    expect(row("full_hold_cloak")).toMatchObject({ soldHere: true, canBuy: true, price: 25_000_000 });
    expect(row("forged_credentials")).toMatchObject({ soldHere: true, canBuy: true });
    expect(row("hull_swap_bay")).toMatchObject({ soldHere: false, canBuy: false, denial: "Sold at the Stardock" });
    expect(atMarket.forgeTargets.map((t) => t.portId).sort()).toEqual([w.stardockA.id, w.stardockB.id].sort());

    await moveTo(a.playerId, 1);
    const atDock = await a.caller.luxury.catalog();
    const slot = atDock.items.find((i) => i.key === "module_slot")!;
    expect(slot).toMatchObject({ soldHere: true, canBuy: false, minLegendRank: 20 });
    expect(slot.denial).toContain("Requires Legend 20");
    expect(atDock.items.find((i) => i.key === "hull_swap_bay")).toMatchObject({ canBuy: true });

    await db.update(players).set({ credits: 1_000 }).where(eq(players.id, a.playerId));
    const broke = await a.caller.luxury.catalog();
    expect(broke.items.find((i) => i.key === "hull_swap_bay")!.denial).toContain("40,000,000");
  });

  it("refuses buying away from the vendor, and every purchase is a recorded sink", async () => {
    const w = await luxuryWorld();
    const a = await enroll(w.id);
    await expect(a.caller.luxury.buy({ key: "hull_swap_bay" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Stardock"),
    });
    const before = await sinkTotal(w.id);
    const bought = await a.caller.luxury.buy({ key: "full_hold_cloak" });
    expect(bought.cost).toBe(25_000_000);
    expect(bought.player.credits).toBe(275_000_000);
    expect(await sinkTotal(w.id)).toBe(before + 25_000_000);
    // One running at a time.
    await expect(a.caller.luxury.buy({ key: "full_hold_cloak" })).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("full-hold cloak — the whole hold reads empty to patrol customs", () => {
  it("a scan that would catch a plain hold registers nothing while the cloak runs, and resumes after", async () => {
    const w = await luxuryWorld();
    const market = await getMarketCatalog(db, w.id);
    const mule = await enroll(w.id);
    const ship = await activeShip(mule.playerId);
    await db.insert(shipCargo).values({ shipId: ship.id, commodity: "black_tech", units: 5, contraband: true, avgCost: 100 });
    const bought = await mule.caller.luxury.buy({ key: "full_hold_cloak" });
    const scanCtx = {
      catalog: DEFAULT_CONTRABAND_CATALOG,
      market,
      config: DEFAULT_SMUGGLING_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      autoBribe: false,
      rng: () => 0, // would always catch
    };
    const scan = (now: Date) =>
      db.transaction(async (tx) => {
        const [p] = await tx.select().from(players).where(eq(players.id, mule.playerId)).for("update");
        return runPatrolScan(tx, { ...scanCtx, player: p!, now });
      });
    const hidden = await scan(new Date());
    expect(hidden).toMatchObject({ scanned: false, caught: false, seizedUnits: 0, alignmentAwarded: 0 });
    expect((await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id)))[0]!.units).toBe(5);

    // Past its 24h window the customs scan sees the hold again.
    const after = new Date(new Date(bought.expiresAt!).getTime() + 60_000);
    const caught = await scan(after);
    expect(caught).toMatchObject({ scanned: true, caught: true });
  });
});

describe("forged credentials — pass the GATE at one Stardock, never the WARRANT", () => {
  it("a −1000 pirate docks at the named Stardock only, and buys a lawful item there", async () => {
    const w = await luxuryWorld();
    const pirate = await enroll(w.id, { alignment: -1_000 });
    await moveTo(pirate.playerId, 1);
    await expect(pirate.caller.trade.port({ portId: w.stardockA.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("denies you docking"),
    });

    await moveTo(pirate.playerId, 0);
    await expect(pirate.caller.luxury.buy({ key: "forged_credentials" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(pirate.caller.luxury.buy({ key: "forged_credentials", portId: w.blackmarket.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const papers = await pirate.caller.luxury.buy({ key: "forged_credentials", portId: w.stardockA.id });
    expect(papers.cost).toBe(50_000_000);
    expect(new Date(papers.expiresAt!).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 3600_000);
    await expect(pirate.caller.luxury.buy({ key: "forged_credentials", portId: w.stardockB.id })).rejects.toMatchObject({
      code: "CONFLICT",
    });

    // Stardock A: query AND mutation flavours clear the gate.
    await moveTo(pirate.playerId, 1);
    await expect(pirate.caller.trade.port({ portId: w.stardockA.id })).resolves.toBeTruthy();
    await expect(pirate.caller.trade.buy({ portId: w.stardockA.id, commodity: "fuel", units: 1 })).resolves.toBeTruthy();
    const bay = await pirate.caller.luxury.buy({ key: "hull_swap_bay" });
    expect(bay.expiresAt).toBeNull();

    // Stardock B: the papers don't name it.
    await moveTo(pirate.playerId, 2);
    await expect(pirate.caller.trade.port({ portId: w.stardockB.id })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Expired papers clear nothing.
    await db
      .update(playerLuxuries)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(and(eq(playerLuxuries.playerId, pirate.playerId), eq(playerLuxuries.itemKey, "forged_credentials")));
    await moveTo(pirate.playerId, 1);
    await expect(pirate.caller.trade.port({ portId: w.stardockA.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("arrest-at-dock still applies: a live Federation warrant is seized from the wallet", async () => {
    const w = await luxuryWorld();
    const pirate = await enroll(w.id, { alignment: -1_000 });
    await pirate.caller.luxury.buy({ key: "forged_credentials", portId: w.stardockA.id });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: pirate.playerId, source: "federation", amount: 6_000 });
    const [before] = await db.select().from(players).where(eq(players.id, pirate.playerId));
    await moveTo(pirate.playerId, 1);
    await expect(pirate.caller.trade.buy({ portId: w.stardockA.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("seized"),
    });
    const [after] = await db.select().from(players).where(eq(players.id, pirate.playerId));
    expect(after!.credits).toBe(before!.credits - 6_000);
    // Warrant settled — the forged papers let the next dock through.
    await expect(pirate.caller.trade.buy({ portId: w.stardockA.id, commodity: "fuel", units: 1 })).resolves.toBeTruthy();
  });
});

describe("second module slot — Legend 20, per hull", () => {
  it("gates on Legend 20, needs a fitted stat module, stacks its bonus once more on THIS hull only", async () => {
    const w = await luxuryWorld();
    const cap = await enroll(w.id, { xp: CAP_XP + 19 * LEGEND_STEP });
    await moveTo(cap.playerId, 1);
    await expect(cap.caller.luxury.buy({ key: "module_slot" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Requires Legend 20 (you are Legend 19)"),
    });
    await db.update(players).set({ xp: CAP_XP + 20 * LEGEND_STEP }).where(eq(players.id, cap.playerId));
    await expect(cap.caller.luxury.buy({ key: "module_slot" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Fit Cargo Compressors or Shield Booster first"),
    });

    const ship = await activeShip(cap.playerId);
    const tech = normalizeTech(ship.upgrades);
    await db
      .update(ships)
      .set({ upgrades: { ...tech, modules: { cargo_compressors: true, shield_booster: true } } })
      .where(eq(ships.id, ship.id));
    const store = await cap.caller.luxury.catalog();
    expect(store.legendRank).toBe(20);
    expect(store.moduleChoices.map((m) => m.key)).toEqual(["cargo_compressors", "shield_booster"]);
    await expect(cap.caller.luxury.buy({ key: "module_slot", moduleKey: "combat_ai" })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const bought = await cap.caller.luxury.buy({ key: "module_slot", moduleKey: "shield_booster" });
    expect(bought).toMatchObject({ cost: 100_000_000, module: "shield_booster" });
    const garage = await cap.caller.ship.garage();
    const detail = garage.ships.find((s) => s.id === ship.id)!;
    expect(detail.tech.extraModule).toBe("shield_booster");
    const cls = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === ship.classKey)!;
    const single = maxStatsFor(cls, normalizeTech({ ...tech, modules: { cargo_compressors: true, shield_booster: true } }));
    expect(detail.maxStats.shields - single.shields).toBe(Math.floor(cls.baseStats.shields * 0.15));
    expect(detail.maxStats.holds).toBe(single.holds); // only the chosen module doubles

    await expect(cap.caller.luxury.buy({ key: "module_slot" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("already has a second module slot"),
    });
  });
});

describe("starbase hull-swap bay — cargo crosses with the switch", () => {
  it("moves cargo only at your OWN starbase with the bay; overflow stays aboard; a plain switch is unchanged", async () => {
    const w = await luxuryWorld();
    const owner = await enroll(w.id);
    const [planet] = await db
      .insert(planets)
      .values({ galaxyId: w.id, sectorNumber: 3, name: "Bay World", planetType: "terran", ownerPlayerId: owner.playerId, isStarbase: true })
      .returning();
    expect(planet).toBeTruthy();
    const oldShip = await activeShip(owner.playerId);
    const cls = DEFAULT_SHIP_CATALOG.classes.find((c) => !c.epic && c.baseStats.holds >= 40)!;
    const [parked] = await db
      .insert(ships)
      .values({ playerId: owner.playerId, classKey: cls.key, name: "Parked", active: false, ...cls.baseStats })
      .returning();
    await db.insert(shipCargo).values([
      { shipId: oldShip.id, commodity: "fuel", units: 10, contraband: false, avgCost: 20 },
      { shipId: oldShip.id, commodity: "organics", units: 4, contraband: false, avgCost: 30 },
    ]);
    await db.insert(shipCargo).values({ shipId: parked!.id, commodity: "fuel", units: 10, contraband: false, avgCost: 40 });

    await moveTo(owner.playerId, 3);
    // No bay yet: asking for cargo transfer is refused (nothing changes).
    await expect(owner.caller.ship.switch({ shipId: parked!.id, moveCargo: true })).rejects.toMatchObject({
      message: expect.stringContaining("no hull-swap bay"),
    });

    await moveTo(owner.playerId, 1);
    await owner.caller.luxury.buy({ key: "hull_swap_bay" });
    await moveTo(owner.playerId, 3);
    const switched = await owner.caller.ship.switch({ shipId: parked!.id, moveCargo: true });
    expect(switched.active).toBe(true);
    expect(switched.cargoMovedUnits).toBe(14);
    const cargo = await db.select().from(shipCargo).where(eq(shipCargo.shipId, parked!.id));
    const fuel = cargo.find((c) => c.commodity === "fuel")!;
    expect(fuel).toMatchObject({ units: 20, avgCost: 30 }); // weighted cost basis
    expect(cargo.find((c) => c.commodity === "organics")!.units).toBe(4);
    expect(await db.select().from(shipCargo).where(eq(shipCargo.shipId, oldShip.id))).toEqual([]);

    // Plain switch back (old clients): cargo stays where it is.
    const plain = await owner.caller.ship.switch({ shipId: oldShip.id });
    expect(plain.cargoMovedUnits).toBeUndefined();
    expect((await db.select().from(shipCargo).where(eq(shipCargo.shipId, parked!.id))).length).toBe(2);

    // Overflow: the small hull takes what fits; the rest stays aboard the big one.
    const smallCap = (await owner.caller.ship.garage()).ships.find((s) => s.id === oldShip.id)!.maxStats.holds;
    await db.update(shipCargo).set({ units: smallCap * 3 }).where(and(eq(shipCargo.shipId, parked!.id), eq(shipCargo.commodity, "fuel")));
    await owner.caller.ship.switch({ shipId: parked!.id });
    const back = await owner.caller.ship.switch({ shipId: oldShip.id, moveCargo: true });
    expect(back.cargoMovedUnits).toBeGreaterThan(0);
    expect(back.cargoMovedUnits).toBeLessThanOrEqual(smallCap);
    const leftBehind = await db.select().from(shipCargo).where(eq(shipCargo.shipId, parked!.id));
    expect(leftBehind.reduce((s, l) => s + l.units, 0)).toBe(smallCap * 3 + 4 - back.cargoMovedUnits!);

    // A corp-mate's / someone else's starbase is not your bay.
    const other = await enroll(w.id);
    await db.update(planets).set({ ownerPlayerId: other.playerId }).where(eq(planets.id, planet!.id));
    await expect(owner.caller.ship.switch({ shipId: parked!.id, moveCargo: true })).rejects.toMatchObject({
      code: expect.any(String),
    });
  });
});

describe("#381 ship-cloak tiers", () => {
  it("8h and 24h devices buy at the black market and cloak for their own window; old clients burn the base device", async () => {
    const w = await luxuryWorld();
    const a = await enroll(w.id);
    const catalog = await a.caller.items.catalog();
    const tiers = catalog.filter((i) => i.cloakHours !== null && i.cloakHours !== undefined);
    expect(tiers.map((t) => [t.key, t.cloakHours, t.price])).toEqual([
      ["ship_cloaking_device", 2, 2_500],
      ["ship_cloaking_device_8h", 8, 15_000],
      ["ship_cloaking_device_24h", 24, 60_000],
    ]);

    await a.caller.items.buy({ key: "ship_cloaking_device_8h", quantity: 1 });
    await a.caller.items.buy({ key: "ship_cloaking_device", quantity: 1 });
    const t0 = Date.now();
    const eight = await a.caller.items.cloak({ itemKey: "ship_cloaking_device_8h" });
    const span = new Date(eight.cloakedUntil).getTime() - t0;
    expect(span).toBeGreaterThan(8 * 3600_000 - 60_000);
    expect(span).toBeLessThan(8 * 3600_000 + 60_000);
    expect((await a.caller.items.mine()).ship_cloaking_device_8h).toBe(0);

    await db.update(players).set({ cloakedUntil: null }).where(eq(players.id, a.playerId));
    const base = await a.caller.items.cloak();
    expect(new Date(base.cloakedUntil).getTime() - Date.now()).toBeLessThan(2 * 3600_000 + 60_000);

    await db.update(players).set({ cloakedUntil: null }).where(eq(players.id, a.playerId));
    await expect(a.caller.items.cloak({ itemKey: "ship_cloaking_device_24h" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(a.caller.items.cloak({ itemKey: "goods_cloaking_device" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a stored pre-#381 items row (prod's shape) loads WITH the tiers — no console paste", async () => {
    const w = await luxuryWorld();
    const stored = { ...DEFAULT_ITEMS_CATALOG, items: DEFAULT_ITEMS_CATALOG.items.filter((i) => i.cloakHours === undefined) };
    await db.insert(gameConfig).values({ scope: `galaxy:${w.id}`, key: "items", value: stored, updatedBy: "lux-tests" });
    clearConfigCache();
    const loaded = await getItemsCatalog(db, w.id);
    expect(loaded.items.map((i) => i.key)).toEqual(expect.arrayContaining(["ship_cloaking_device_8h", "ship_cloaking_device_24h"]));
  });
});
