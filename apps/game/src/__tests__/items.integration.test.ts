/**
 * Items leg — inventory, cloaks (activate/break/visibility), garrison
 * staffing. Over real Postgres.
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
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_SHIP_CLOAK_HOURS, initialPortStock } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { ITEM_PURCHASE_SANITY_MAX } from "../repos/items.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function itemsWorld() {
  const id = `itm-test-${randomUUID().slice(0, 8)}`;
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
  const mk = async (archetypeKey: string, sector = 0) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: sector, name: archetype.name, archetype: archetypeKey }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  await mk("standard");
  await mk("blackmarket");
  await mk("merchant_exchange"); // recruitment service — personnel hiring (item 24)
  await mk("standard", 1); // a lawful port with no blackmarket/recruitment service
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: "Garrison World", planetType: "terran" })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, credits = 300_000) {
  const uid = `itm-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Itm ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "itm-tests");
  await seedShipCatalog(db, "itm-tests");
  await seedPlanetConfig(db, "itm-tests");
  await seedItemsCatalog(db, "itm-tests");
});

describe("items.buy", () => {
  it("buys consumables with service gating", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);
    const bought = await a.caller.items.buy({ key: "ship_cloaking_device", quantity: 2 });
    expect(bought.cost).toBe(5_000);
    expect(bought.inventory.ship_cloaking_device).toBe(2);

    // The per-transaction cap is GONE (it stopped nothing — you could buy the
    // limit and buy again immediately). Six in one go is fine now.
    const six = await a.caller.items.buy({ key: "ship_cloaking_device", quantity: 6 });
    expect(six.inventory.ship_cloaking_device).toBe(8);

    // At a lawful-only sector: the service gate fires.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await expect(a.caller.items.buy({ key: "goods_cloaking_device", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("blackmarket service"),
    });
    // Personnel need the recruitment service (item 24) — absent at this port.
    await expect(a.caller.items.buy({ key: "security_fighters", quantity: 10 })).rejects.toMatchObject({
      message: expect.stringContaining("recruitment service"),
    });
    // Back at the starport sector: hiring works.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    await a.caller.items.buy({ key: "security_fighters", quantity: 10 });
  });

  it("sells deployables at the Supply service (v1 buy-then-carry) — service-gated, catalog-priced", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);

    // The merchant exchange (sector 0) runs the supplies service.
    const mines = await a.caller.items.buy({ key: "proximity_mine", quantity: 10 });
    expect(mines.cost).toBe(2_500); // 10 × 250 — the items catalog is THE price authority
    expect(mines.inventory.proximity_mine).toBe(10);
    const limpets = await a.caller.items.buy({ key: "limpet_tracker", quantity: 2 });
    expect(limpets.cost).toBe(8_000); // 2 × 4,000
    const beacons = await a.caller.items.buy({ key: "nav_beacon", quantity: 5 });
    expect(beacons.cost).toBe(12_500); // 5 × 2,500
    expect(beacons.inventory).toMatchObject({ proximity_mine: 10, limpet_tracker: 2, nav_beacon: 5 });

    // Past the old 50/txn ceiling in one order — the cap is gone.
    const bulk = await a.caller.items.buy({ key: "proximity_mine", quantity: 51 });
    expect(bulk.cost).toBe(51 * 250);

    // No supplies service at a plain trading port: refused.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await expect(a.caller.items.buy({ key: "proximity_mine", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("supplies service"),
    });
    await expect(a.caller.items.buy({ key: "nav_beacon", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("supplies service"),
    });
  });

  it("the items catalog query exposes the live prices (client Supply shop reads these)", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);
    const catalog = await a.caller.items.catalog();
    const byKey = Object.fromEntries(catalog.map((i) => [i.key, i]));
    expect(byKey.proximity_mine).toMatchObject({ price: 250, requiresService: "supplies" });
    expect(byKey.limpet_tracker).toMatchObject({ price: 4_000, requiresService: "supplies" });
    expect(byKey.nav_beacon).toMatchObject({ price: 2_500, requiresService: "supplies" });
  });

  it("a retired item is neither listed nor sold, though its catalog row remains", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);
    const catalog = await a.caller.items.catalog();
    expect(catalog.some((i) => i.key === "cloak_field")).toBe(false);
    await expect(a.caller.items.buy({ key: "cloak_field", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("no longer sold"),
    });
  });
});

describe("ship cloak", () => {
  it("runs a FIXED window from activation — never to the next world boundary (v2.0.8)", async () => {
    const w = await itemsWorld();
    const sneak = await enroll(w.id);
    await sneak.caller.items.buy({ key: "ship_cloaking_device", quantity: 1 });
    const at = Date.now();
    const cloaked = await sneak.caller.items.cloak();
    const window = new Date(cloaked.cloakedUntil).getTime() - at;
    const expected = DEFAULT_SHIP_CLOAK_HOURS * 3600_000;
    // Same duration whenever you press the button (it used to be anywhere
    // from 4 hours to one minute, depending on the 4h tick).
    expect(window).toBeGreaterThan(expected - 60_000);
    expect(window).toBeLessThanOrEqual(expected + 60_000);
  });

  it("activates for the configured window, hides from views, breaks on action, and StarNav 4+ reveals", async () => {
    const w = await itemsWorld();
    const sneak = await enroll(w.id);
    await sneak.caller.items.buy({ key: "ship_cloaking_device", quantity: 2 });
    const cloaked = await sneak.caller.items.cloak();
    expect(new Date(cloaked.cloakedUntil).getTime()).toBeGreaterThan(Date.now());
    await expect(sneak.caller.items.cloak()).rejects.toMatchObject({ message: expect.stringContaining("Already") });

    // Blind watcher: sees nothing.
    const watcher = await enroll(w.id);
    let view = await watcher.caller.nav.sector();
    expect(view.sector.players).toEqual([]);
    // Combat can't find them either (and the error doesn't leak the cloak).
    await expect(watcher.caller.combat.initiate({ targetPlayerId: sneak.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("not in this sector"),
    });

    // StarNav-3 alone stays blind — but on a patrol hull (sensor_edge = +1
    // effective StarNav for cloak reveal) it sees through.
    const [watcherShip] = await db.select().from(ships).where(and(eq(ships.playerId, watcher.playerId), eq(ships.active, true)));
    await db.update(ships).set({ upgrades: { starNav: { installed: true, level: 3 } } }).where(eq(ships.id, watcherShip!.id));
    view = await watcher.caller.nav.sector();
    expect(view.sector.players).toEqual([]);
    await db.update(ships).set({ classKey: "sector_warden" }).where(eq(ships.id, watcherShip!.id));
    view = await watcher.caller.nav.sector();
    expect(view.sector.players.map((p) => p.id)).toContain(sneak.playerId);

    // StarNav-4 watcher sees through (any hull).
    await db.update(ships).set({ classKey: "starter_scout", upgrades: { starNav: { installed: true, level: 4 } } }).where(eq(ships.id, watcherShip!.id));
    view = await watcher.caller.nav.sector();
    expect(view.sector.players.map((p) => p.id)).toContain(sneak.playerId);

    // Acting drops the cloak: the sneak trades → visible to everyone again.
    const port = view.sector.ports.find((p) => p.archetype === "standard")!;
    await sneak.caller.trade.buy({ portId: port.id, commodity: "fuel", units: 1 });
    const [row] = await db.select().from(players).where(eq(players.id, sneak.playerId));
    expect(row!.cloakedUntil).toBeNull();
  });
});

describe("items.garrison", () => {
  it("staffs a claimed planet from inventory, caps enforced, withdraw returns personnel", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.planet.id });
    await a.caller.items.buy({ key: "security_fighters", quantity: 100 });

    const deployed = await a.caller.items.garrison({ planetId: w.planet.id, quantity: 60, direction: "deploy" });
    expect(deployed.garrison).toBe(60);
    expect(deployed.inventory.security_fighters).toBe(40);

    // Cap: base 500 (no citadel) — 500 more would exceed.
    await a.caller.items.buy({ key: "security_fighters", quantity: 100 });
    await expect(
      a.caller.items.garrison({ planetId: w.planet.id, quantity: 441 + 100, direction: "deploy" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" }); // exceeds what's aboard
    const withdrawn = await a.caller.items.garrison({ planetId: w.planet.id, quantity: 25, direction: "withdraw" });
    expect(withdrawn.garrison).toBe(35);
    expect(withdrawn.inventory.security_fighters).toBe(140 + 25);

    // Non-owner rejected.
    const stranger = await enroll(w.id);
    await expect(
      stranger.caller.items.garrison({ planetId: w.planet.id, quantity: 1, direction: "deploy" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("items.garrison — corpmates (#409)", () => {
  it("any corpmate deploys; withdrawing needs rank or planet.build; the info preview agrees", async () => {
    // Lucifer's case: the LEADER does not hold the deed; a corpmate does.
    const w = await itemsWorld();
    const leader = await enroll(w.id);
    const { corp } = await leader.caller.corps.create({ name: `Grsn ${randomUUID().slice(0, 4)}` });
    const owner = await enroll(w.id);
    await owner.caller.corps.join({ corpId: corp.id });
    await owner.caller.planets.claim({ planetId: w.planet.id });
    const member = await enroll(w.id);
    await member.caller.corps.join({ corpId: corp.id });
    for (const p of [leader, member]) await p.caller.items.buy({ key: "security_fighters", quantity: 20 });

    // Deploy is a gift: leader and plain member both may.
    expect((await leader.caller.items.garrison({ planetId: w.planet.id, quantity: 10, direction: "deploy" })).garrison).toBe(10);
    expect((await member.caller.items.garrison({ planetId: w.planet.id, quantity: 10, direction: "deploy" })).garrison).toBe(20);

    // Withdraw: the member is refused under the default policy; rank is not.
    expect((await member.caller.planets.info({ planetId: w.planet.id })).garrisonPolicy).toEqual({ deploy: true, withdraw: false });
    await expect(
      member.caller.items.garrison({ planetId: w.planet.id, quantity: 5, direction: "withdraw" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await leader.caller.planets.info({ planetId: w.planet.id })).garrisonPolicy).toEqual({ deploy: true, withdraw: true });
    expect((await leader.caller.items.garrison({ planetId: w.planet.id, quantity: 5, direction: "withdraw" })).garrison).toBe(15);

    // planet.build opens member withdrawals (spec §7.4's key for spending a member's garrison).
    await leader.caller.corps.settings({ policies: { planet: { build: true } } });
    expect((await member.caller.planets.info({ planetId: w.planet.id })).garrisonPolicy.withdraw).toBe(true);
    expect((await member.caller.items.garrison({ planetId: w.planet.id, quantity: 5, direction: "withdraw" })).garrison).toBe(10);
  });
});

describe("purchase quantity is bounded by your wallet, not by a per-txn rule", () => {
  it("buys well past the old maxPerTxn ceiling in one go", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ credits: 5_000_000 }).where(eq(players.id, a.playerId));

    // proximity_mine used to cap at 50 per transaction — a cap that stopped
    // nothing, since you could immediately buy another 50.
    const r = await a.caller.items.buy({ key: "proximity_mine", quantity: 400 });
    expect(r.cost).toBe(400 * 250);
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.inventory as Record<string, number>).proximity_mine).toBe(400);
  });

  it("still refuses nonsense — zero, negative, fractional, and absurd", async () => {
    const w = await itemsWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ credits: 5_000_000 }).where(eq(players.id, a.playerId));
    for (const quantity of [0, -5, 1.5, ITEM_PURCHASE_SANITY_MAX + 1]) {
      await expect(
        a.caller.items.buy({ key: "proximity_mine", quantity })
      ).rejects.toMatchObject({ code: expect.stringMatching(/BAD_REQUEST|PRECONDITION_FAILED/) });
    }
  });
});
