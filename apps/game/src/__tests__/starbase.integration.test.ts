/**
 * Starbase vaults + corp ship pool (walkthrough item 23) over real Postgres:
 * owner-only vault (corp-mate DENIED), in-sector enforcement, wallet↔vault
 * only (bank untouched), item vault against the consumables catalog, donation
 * (strips cargo, preserves spec), claim (arrives inactive + empty), the
 * raid-can't-loot-the-vault doctrine, and capture transferring both vaults
 * and the pool intact (orphaned-but-intact when the captor is corpless).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  planets,
  players,
  pooledShips,
  seasons,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_PLANET_CONFIG, DEFAULT_SHIP_CATALOG } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPlanet } from "../repos/planets.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function starbaseWorld() {
  const id = `stb-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 2,
    seed: "s",
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: `Base-${randomUUID().slice(0, 4)}`, planetType: "terran" })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, opts: { credits?: number } = {}) {
  const uid = `stb-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Stb ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: opts.credits ?? 500_000, sectorNumber: 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Claim + flip to starbase directly (buildStarbase's ladder is tested in planets). */
async function makeStarbase(owner: Awaited<ReturnType<typeof enroll>>, planetId: string) {
  await owner.caller.planets.claim({ planetId });
  await db.update(planets).set({ isStarbase: true, truceUntil: null }).where(eq(planets.id, planetId));
}

/** A spare inactive hull in the donor's garage, with cargo + upgrades aboard. */
async function garageShip(playerId: string, opts: { cargo?: boolean } = {}) {
  const upgrades = {
    holdTier: 2,
    shieldTier: 1,
    warpDrive: { installed: true, level: 3 },
    starNav: { installed: true, level: 4 },
    modules: { combat_ai: true },
  };
  const [ship] = await db
    .insert(ships)
    .values({
      playerId,
      classKey: "starter_scout",
      name: "Spare Hull",
      active: false,
      holds: 80,
      shields: 60,
      fighters: 40,
      torps: 5,
      hull: 90,
      upgrades,
      equippedItems: ["lucky_charm"],
    })
    .returning();
  if (opts.cargo !== false) {
    await db.insert(shipCargo).values({ shipId: ship!.id, commodity: "fuel", units: 30, contraband: false });
  }
  return { ship: ship!, upgrades };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "stb-tests");
  await seedShipCatalog(db, "stb-tests");
  await seedPlanetConfig(db, "stb-tests");
  await seedItemsCatalog(db, "stb-tests");
});

describe("starbase.vaultDeposit / vaultWithdraw — credits", () => {
  it("moves wallet↔vault, leaves the bank untouched, and enforces balances", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    // Fix the post-claim wallet to a known 100k (claim just spent 150k).
    await db.update(players).set({ credits: 100_000, bankCredits: 77_777 }).where(eq(players.id, owner.playerId));

    const dep = await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 60_000 });
    expect(dep.vault.credits).toBe(60_000);
    expect(dep.player.credits).toBe(40_000);

    const wd = await owner.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 25_000 });
    expect(wd.vault.credits).toBe(35_000);
    expect(wd.player.credits).toBe(65_000);

    // Wallet↔vault ONLY — the bank never participates.
    const [row] = await db.select().from(players).where(eq(players.id, owner.playerId));
    expect(row!.bankCredits).toBe(77_777);

    // Over-withdraw and over-deposit both refuse.
    await expect(owner.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 35_001 })).rejects.toMatchObject({
      message: expect.stringContaining("vault does not hold"),
    });
    await expect(owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 65_001 })).rejects.toMatchObject({
      message: expect.stringContaining("wallet"),
    });
  });

  it("refuses out-of-sector owners, corp-mates (owner-only doctrine), and non-starbases", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id);
    const mate = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 10_000 });

    // Corp-mates NEVER touch the vault (v1 doctrine) — even in-sector.
    const { corp } = await owner.caller.corps.create({ name: `Vault ${randomUUID().slice(0, 4)}` });
    await mate.caller.corps.join({ corpId: corp.id });
    await expect(mate.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 1_000 })).rejects.toMatchObject({
      message: expect.stringContaining("owner alone"),
    });
    await expect(mate.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 1_000 })).rejects.toMatchObject({
      message: expect.stringContaining("owner alone"),
    });

    // The owner from the wrong sector is refused too.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, owner.playerId));
    await expect(owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 1_000 })).rejects.toMatchObject({
      message: expect.stringContaining("sector"),
    });
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, owner.playerId));

    // No starbase, no vault.
    const [plain] = await db
      .insert(planets)
      .values({ galaxyId: w.id, sectorNumber: 0, name: "Plain", planetType: "terran", ownerPlayerId: owner.playerId })
      .returning();
    await expect(owner.caller.starbase.vaultDeposit({ planetId: plain!.id, amount: 1_000 })).rejects.toMatchObject({
      message: expect.stringContaining("no starbase"),
    });
  });
});

describe("starbase item vault", () => {
  it("moves consumables inventory↔vault and validates against the catalog", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    await db.update(players).set({ inventory: { security_fighters: 50, ship_cloaking_device: 2 } }).where(eq(players.id, owner.playerId));

    const dep = await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 30, itemKey: "security_fighters" });
    expect(dep.vault.items).toEqual({ security_fighters: 30 });
    expect(dep.inventory.security_fighters).toBe(20);

    const wd = await owner.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 10, itemKey: "security_fighters" });
    expect(wd.vault.items).toEqual({ security_fighters: 20 });
    expect(wd.inventory.security_fighters).toBe(30);

    // Not a consumable in the catalog → refused.
    await expect(
      owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 1, itemKey: "battle_moon" })
    ).rejects.toMatchObject({ message: expect.stringContaining("does not accept") });
    // More than aboard / more than vaulted → refused.
    await expect(
      owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 99, itemKey: "ship_cloaking_device" })
    ).rejects.toMatchObject({ message: expect.stringContaining("aboard") });
    await expect(
      owner.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 21, itemKey: "security_fighters" })
    ).rejects.toMatchObject({ message: expect.stringContaining("does not hold") });
  });

  it("accepts the deployables (items catalog keys — v1 buy-then-carry, #118 vault)", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    await db
      .update(players)
      .set({ inventory: { proximity_mine: 40, limpet_tracker: 3, nav_beacon: 2 } })
      .where(eq(players.id, owner.playerId));

    const dep = await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 25, itemKey: "proximity_mine" });
    expect(dep.vault.items).toEqual({ proximity_mine: 25 });
    expect(dep.inventory.proximity_mine).toBe(15);

    const wd = await owner.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 10, itemKey: "proximity_mine" });
    expect(wd.vault.items).toEqual({ proximity_mine: 15 });
    expect(wd.inventory.proximity_mine).toBe(25);

    const lmp = await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 3, itemKey: "limpet_tracker" });
    expect(lmp.vault.items).toEqual({ proximity_mine: 15, limpet_tracker: 3 });
    expect(lmp.inventory.limpet_tracker).toBe(0);
  });
});

describe("starbase.donateShip / claimShip — corp ship pool", () => {
  it("donation strips cargo but preserves the spec; claim arrives inactive and empty", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id);
    const mate = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    const { corp } = await owner.caller.corps.create({ name: `Pool ${randomUUID().slice(0, 4)}` });
    await mate.caller.corps.join({ corpId: corp.id });

    const { ship: spare, upgrades } = await garageShip(owner.playerId);

    // Active ships can't be donated.
    const [active] = await db
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, owner.playerId), eq(ships.active, true)));
    await expect(owner.caller.starbase.donateShip({ planetId: w.planet.id, shipId: active!.id })).rejects.toMatchObject({
      message: expect.stringContaining("active ship"),
    });

    const donated = await owner.caller.starbase.donateShip({ planetId: w.planet.id, shipId: spare.id });
    expect(donated.pooled.classKey).toBe("starter_scout");

    // The ships row (and its cargo) are GONE; the pool row preserves the spec.
    expect(await db.select().from(ships).where(eq(ships.id, spare.id))).toHaveLength(0);
    expect(await db.select().from(shipCargo).where(eq(shipCargo.shipId, spare.id))).toHaveLength(0);
    const [pooledRow] = await db.select().from(pooledShips).where(eq(pooledShips.id, donated.pooled.id));
    expect(pooledRow).toMatchObject({
      planetId: w.planet.id,
      classKey: "starter_scout",
      name: "Spare Hull",
      holds: 80,
      shields: 60,
      fighters: 40,
      torps: 5,
      hull: 90,
      upgrades, // drives + StarNav + tiers ride along
    });

    // The pool shows to corp members via starbase.info (vault stays owner-only).
    const mateView = await mate.caller.starbase.info({ planetId: w.planet.id });
    expect(mateView.vault).toBeNull();
    expect(mateView.pool).toHaveLength(1);
    expect(mateView.pool![0]).toMatchObject({ id: donated.pooled.id, donorHandle: expect.any(String), className: expect.any(String) });
    const ownerView = await owner.caller.starbase.info({ planetId: w.planet.id });
    expect(ownerView.vault).toEqual({ credits: 0, items: {} });

    // A corp-mate in-sector claims: garage arrival, INACTIVE, empty holds, spec intact.
    const claimed = await mate.caller.starbase.claimShip({ planetId: w.planet.id, pooledShipId: donated.pooled.id });
    expect(claimed.ship.active).toBe(false);
    const [arrived] = await db.select().from(ships).where(eq(ships.id, claimed.ship.id));
    expect(arrived).toMatchObject({
      playerId: mate.playerId,
      active: false,
      classKey: "starter_scout",
      holds: 80,
      shields: 60,
      fighters: 40,
      torps: 5,
      hull: 90,
      upgrades,
    });
    expect(await db.select().from(shipCargo).where(eq(shipCargo.shipId, claimed.ship.id))).toHaveLength(0);
    expect(await db.select().from(pooledShips).where(eq(pooledShips.planetId, w.planet.id))).toHaveLength(0);
  });

  it("pool ops need a CORP starbase, corp membership, and co-location", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id);
    const outsider = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    const { ship: spare } = await garageShip(owner.playerId);

    // Owner not in a corp → not a corp starbase, no pool.
    await expect(owner.caller.starbase.donateShip({ planetId: w.planet.id, shipId: spare.id })).rejects.toMatchObject({
      message: expect.stringContaining("corp starbase"),
    });
    const soloView = await owner.caller.starbase.info({ planetId: w.planet.id });
    expect(soloView.corpStarbase).toBe(false);
    expect(soloView.pool).toBeNull();

    // Corp formed → the owner can donate; outsiders (no corp / other corp) cannot.
    await owner.caller.corps.create({ name: `Gate ${randomUUID().slice(0, 4)}` });
    await expect(outsider.caller.starbase.donateShip({ planetId: w.planet.id, shipId: spare.id })).rejects.toMatchObject({
      message: expect.stringContaining("owning corporation"),
    });
    const outsiderView = await outsider.caller.starbase.info({ planetId: w.planet.id });
    expect(outsiderView.pool).toBeNull();

    // Out of sector → refused even for the member.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, owner.playerId));
    await expect(owner.caller.starbase.donateShip({ planetId: w.planet.id, shipId: spare.id })).rejects.toMatchObject({
      message: expect.stringContaining("sector"),
    });
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, owner.playerId));
    await owner.caller.starbase.donateShip({ planetId: w.planet.id, shipId: spare.id });
  });
});

describe("vault doctrine — raids never touch it, capture transfers it", () => {
  it("a WINNING raid loots storage + wallet but the vault stays whole", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id, { credits: 500_000 });
    const attacker = await enroll(w.id);
    await makeStarbase(owner, w.planet.id);
    await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 123_456 });
    await db
      .update(planets)
      .set({ storage: { fuel: 100, organics: 0, equipment: 0 }, garrison: 10, vaultItems: { security_fighters: 40 } })
      .where(eq(planets.id, w.planet.id));
    const [ship] = await db
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));
    await db.update(ships).set({ fighters: 200, shields: 150, torps: 0, hull: 100, holds: 100 }).where(eq(ships.id, ship!.id));

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config: DEFAULT_PLANET_CONFIG,
      volumes: { fuel: 1, organics: 1, equipment: 2 },
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: () => 0, // forced win
    });
    expect(r.won).toBe(true);
    expect(r.lootCredits).toBeGreaterThan(0); // the WALLET bled…
    const [after] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(after!.vaultCredits).toBe(123_456); // …the vault did NOT
    expect(after!.vaultItems).toEqual({ security_fighters: 40 });
  });

  it("capture moves both vaults AND the pool to the new owner intact (orphaned pool until a corp forms)", async () => {
    const w = await starbaseWorld();
    const owner = await enroll(w.id, { credits: 500_000 });
    const captor = await enroll(w.id, { credits: 500_000 });
    await makeStarbase(owner, w.planet.id);

    // Stock the vaults + pool: owner corp so the donation path itself runs.
    const { corp: oldCorp } = await owner.caller.corps.create({ name: `Fallen ${randomUUID().slice(0, 4)}` });
    await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 88_000 });
    await db.update(players).set({ inventory: { ship_cloaking_device: 3 } }).where(eq(players.id, owner.playerId));
    await owner.caller.starbase.vaultDeposit({ planetId: w.planet.id, amount: 3, itemKey: "ship_cloaking_device" });
    const { ship: spare } = await garageShip(owner.playerId);
    const donated = await owner.caller.starbase.donateShip({ planetId: w.planet.id, shipId: spare.id });
    await db.update(planets).set({ garrison: 0 }).where(eq(planets.id, w.planet.id));

    const r = await captor.caller.planets.capture({ planetId: w.planet.id });
    expect(r.previousOwnerId).toBe(owner.playerId);

    // The planet row carried the vaults across intact.
    const [after] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(after!.ownerPlayerId).toBe(captor.playerId);
    expect(after!.vaultCredits).toBe(88_000);
    expect(after!.vaultItems).toEqual({ ship_cloaking_device: 3 });
    // The pool row survived, still keyed to the planet.
    expect(await db.select().from(pooledShips).where(eq(pooledShips.planetId, w.planet.id))).toHaveLength(1);

    // The NEW owner commands the vault; the dispossessed owner is locked out.
    const wd = await captor.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 88_000 });
    expect(wd.player.credits).toBe(500_000 + 88_000); // capture costs turns, not credits
    await expect(owner.caller.starbase.vaultWithdraw({ planetId: w.planet.id, amount: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("owner alone"),
    });

    // Corpless captor: pool is orphaned but intact — donate/claim refuse…
    await expect(
      captor.caller.starbase.claimShip({ planetId: w.planet.id, pooledShipId: donated.pooled.id })
    ).rejects.toMatchObject({ message: expect.stringContaining("corp starbase") });
    // …and members of the OLD corp are locked out too (access derives from the CURRENT owner).
    const oldMate = await enroll(w.id);
    await oldMate.caller.corps.join({ corpId: oldCorp.id });
    await expect(
      oldMate.caller.starbase.claimShip({ planetId: w.planet.id, pooledShipId: donated.pooled.id })
    ).rejects.toMatchObject({ message: expect.stringContaining("corp starbase") });

    // A corp forms around the new owner → the orphaned pool wakes up.
    await captor.caller.corps.create({ name: `Risen ${randomUUID().slice(0, 4)}` });
    const claimed = await captor.caller.starbase.claimShip({ planetId: w.planet.id, pooledShipId: donated.pooled.id });
    expect(claimed.ship.active).toBe(false);
    const [arrived] = await db.select().from(ships).where(eq(ships.id, claimed.ship.id));
    expect(arrived!.playerId).toBe(captor.playerId);
  });
});
