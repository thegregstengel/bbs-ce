/**
 * Tech hub v1-restore modules — end-to-end over real Postgres: the storefront
 * query, purchase gating, and every dynamic wiring point (holds capacity in
 * trade, repair-to-full boosted shields, warp cost discount) reading the
 * module flag at request time — never a snapshotted stat.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  seedTechhubCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_PROGRESSION_CONFIG, initialPortStock, xpForLevel } from "@bbs/domain";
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

async function buildPort(galaxyId: string, sectorNumber: number, archetypeKey: string) {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber, name: archetype.name, archetype: archetypeKey })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

/** Stardock (market+repair+shipyard) and a tech hub in sector 0; a link chain for warps. */
async function techWorld(opts: { credits?: number; xp?: number } = {}) {
  const id = `tech-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 4, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db
    .insert(sectors)
    .values([0, 1, 2, 3].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  const links: Array<{ galaxyId: string; fromSector: number; toSector: number }> = [];
  for (let n = 0; n < 3; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
  await db.insert(sectorLinks).values(links);
  const dock = await buildPort(id, 0, "stardock");
  await buildPort(id, 0, "tech");

  const uid = `tech-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Tek ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  await db
    .update(players)
    .set({ credits: opts.credits ?? 2_000_000, xp: opts.xp ?? 20_000 }) // xp 20k → level 15: clears every module gate
    .where(eq(players.id, player.id));
  return { id, caller, playerId: player.id, dockId: dock.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "tech-tests");
  await seedShipCatalog(db, "tech-tests");
  await seedTechhubCatalog(db, "tech-tests");
  await seedProgressionConfig(db, "tech-tests");
});

describe("ship.techhub (storefront)", () => {
  it("returns the full catalog with server-evaluated gates and installed flags", async () => {
    // Exactly level 5 on the shipped curve: compressors yes, booster no.
    // Derived — the curve is re-tuned per season (100-ladder, 2026-08-15).
    const w = await techWorld({ xp: xpForLevel(5, DEFAULT_PROGRESSION_CONFIG.curve) });
    const { playerLevel, modules } = await w.caller.ship.techhub();
    expect(playerLevel).toBe(5);
    expect(modules.map((m) => m.key)).toEqual(
      expect.arrayContaining([
        "cargo_compressors", "shield_booster", "combat_ai", "warp_optimizer",
        "advanced_sensors", "attack_systems", "armor_plating", "stealth_plating",
        "patrol_transponder", "false_manifest",
      ])
    );
    expect(modules.find((m) => m.key === "cargo_compressors")).toMatchObject({ cost: 8_000, canInstall: true, installed: false });
    expect(modules.find((m) => m.key === "shield_booster")).toMatchObject({ canInstall: false, denial: "Requires level 6" });
    expect(modules.find((m) => m.key === "patrol_transponder")).toMatchObject({
      canInstall: false,
      denial: "Requires level 15", // level gate fronts the faction lock
    });

    await w.caller.ship.installModule({ moduleKey: "cargo_compressors" });
    const after = await w.caller.ship.techhub();
    expect(after.modules.find((m) => m.key === "cargo_compressors")).toMatchObject({ installed: true, canInstall: false });
  });

  it("faction locks read the GALAXY's memberAlignment, not the defaults", async () => {
    const w = await techWorld({ xp: 5_000_000 });
    // Season knob: Federation membership at +100 (default 500).
    await db.insert(gameConfig).values({
      scope: `galaxy:${w.id}`,
      key: "factions",
      version: 1,
      value: { memberAlignment: 100 },
      active: true,
      updatedBy: "test",
    });
    await db.update(players).set({ alignment: 200 }).where(eq(players.id, w.playerId));
    const { modules } = await w.caller.ship.techhub();
    expect(modules.find((m) => m.key === "patrol_transponder")).toMatchObject({ canInstall: true, denial: null });
    const bought = await w.caller.ship.installModule({ moduleKey: "patrol_transponder" });
    expect(bought.ship.tech.modules.patrol_transponder).toBe(true);
  });

  it("requires a tech hub in the sector", async () => {
    const w = await techWorld();
    await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    await expect(w.caller.ship.techhub()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("tech hub"),
    });
  });
});

describe("cargo_compressors: +20% capacity, dynamic at every read", () => {
  it("trade buy accepts cargo beyond tier holds but within the compressor bonus", async () => {
    const w = await techWorld();
    // Starter scout: 20 base holds. 20 fuel fills it; 21 must fail bare.
    await expect(w.caller.trade.buy({ portId: w.dockId, commodity: "fuel", units: 21 })).rejects.toMatchObject({
      message: expect.stringContaining("cargo space"),
    });

    await w.caller.ship.installModule({ moduleKey: "cargo_compressors" });
    // floor(20 × 0.20) = 4 bonus holds → 24 fits, 25 does not.
    await w.caller.trade.buy({ portId: w.dockId, commodity: "fuel", units: 24 });
    await expect(w.caller.trade.buy({ portId: w.dockId, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("cargo space"),
    });

    // The stat column stays un-snapshotted; the bonus lives in maxStats output.
    const [row] = await db.select().from(ships).where(eq(ships.playerId, w.playerId));
    expect(row!.holds).toBe(20);
    const { ships: garage } = await w.caller.ship.garage();
    expect(garage[0]!.maxStats.holds).toBe(24);
    expect(garage[0]!.tech.modules["cargo_compressors"]).toBe(true);

    // Screens read the same one-path capacity.
    const screen = await w.caller.screens.ship();
    expect(screen.cargoCapacity).toBe(24);
    expect(screen.cargoUsed).toBe(24);
  });
});

describe("shield_booster: +15% max shields, dynamic at every read", () => {
  it("repair fills to the boosted ceiling and charges for the boosted missing shields", async () => {
    const w = await techWorld();
    await w.caller.ship.installModule({ moduleKey: "shield_booster" });

    // Starter scout: 15 base shields → boosted max 15 + floor(15 × 0.15) = 17.
    const detail = (await w.caller.ship.garage()).ships[0]!;
    expect(detail.maxStats.shields).toBe(17);

    await db.update(ships).set({ shields: 5 }).where(eq(ships.playerId, w.playerId));
    const repaired = await w.caller.ship.repair();
    expect(repaired.ship.shields).toBe(17);
    expect(repaired.cost).toBeGreaterThan(0);
  });
});

describe("warp_optimizer: 1 fewer warp turn, floored at 1", () => {
  it("discounts preview and the executed warp cost", async () => {
    const w = await techWorld();
    // Visit 0→3 the legitimate way so warps are legal.
    for (let n = 0; n < 3; n++) await w.caller.nav.move({ fromSector: n, toSector: n + 1 });
    for (let n = 3; n > 0; n--) await w.caller.nav.move({ fromSector: n, toSector: n - 1 });

    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // tier 2 — warp-capable
    await w.caller.ship.installDrive({ drive: "warp" }); // level 1
    const bare = await w.caller.nav.warpPreview({ toSector: 3 });
    expect(bare.cost).toBe(3); // ceil(3/1)

    await w.caller.ship.installModule({ moduleKey: "warp_optimizer" });
    const tuned = await w.caller.nav.warpPreview({ toSector: 3 });
    expect(tuned.cost).toBe(2);

    const before = (await w.caller.player.me()).enrollment!.player.turns;
    const warped = await w.caller.nav.warp({ toSector: 3 });
    expect(warped.cost).toBe(2);
    expect((await w.caller.player.me()).enrollment!.player.turns).toBe(before - 2);

    // Floor at 1: a 1-hop warp still costs 1.
    const short = await w.caller.nav.warpPreview({ toSector: 2 });
    expect(short.distance).toBe(1);
    expect(short.cost).toBe(1);
  });
});

describe("combat modules: flags land on the ship for the resolver/siege paths", () => {
  it("combat_ai and advanced_sensors install once and ride ships.upgrades.modules", async () => {
    const w = await techWorld();
    const ai = await w.caller.ship.installModule({ moduleKey: "combat_ai" });
    expect(ai.cost).toBe(15_000);
    const sensors = await w.caller.ship.installModule({ moduleKey: "advanced_sensors" });
    expect(sensors.cost).toBe(15_000);
    await expect(w.caller.ship.installModule({ moduleKey: "combat_ai" })).rejects.toMatchObject({
      message: expect.stringContaining("already fitted"),
    });

    const detail = (await w.caller.ship.garage()).ships[0]!;
    expect(detail.tech.modules).toMatchObject({ combat_ai: true, advanced_sensors: true });

    // Past the level gates (level 15), the faction locks take over in the storefront.
    const { modules } = await w.caller.ship.techhub();
    expect(modules.find((m) => m.key === "patrol_transponder")).toMatchObject({
      canInstall: false,
      denial: expect.stringContaining("federation"),
    });
    expect(modules.find((m) => m.key === "false_manifest")).toMatchObject({
      canInstall: false,
      denial: expect.stringContaining("pirate"),
    });

    // player.me carries the same shipDetail — the mobile seam reads modules from here.
    const me = await w.caller.player.me();
    expect(me.enrollment!.ship!.tech.modules).toMatchObject({ combat_ai: true, advanced_sensors: true });
    expect(me.enrollment!.ship!.maxStats.holds).toBe(20);
  });
});
