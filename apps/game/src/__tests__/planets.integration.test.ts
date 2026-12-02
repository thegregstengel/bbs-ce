/**
 * Planets module — v1 planetEconomy port + B3 (corp-internal transfer) +
 * the C3 policy toggles finally enforced. Over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { awardXp, DEFAULT_PLANET_CONFIG, planetProduction, structureBuildXp, structureCost } from "@bbs/domain";
import { getProgressionConfig, getXpMultiplier } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { runPlanetProductionTick } from "../repos/planets.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function planetWorld() {
  const id = `pln-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "federation" as const },
    { galaxyId: id, number: 2, gridX: 2, gridY: 0, region: "outer" as const, territory: "unincorporated" as const },
  ]);
  const mk = async (sector: number) => {
    const [p] = await db
      .insert(planets)
      .values({ galaxyId: id, sectorNumber: sector, name: `P${sector}-${randomUUID().slice(0, 4)}`, planetType: "terran" })
      .returning();
    return p!;
  };
  return { id, open: await mk(0), fed: await mk(1), outer: await mk(2) };
}

async function enroll(galaxyId: string, opts: { credits?: number; sector?: number; alignment?: number } = {}) {
  const uid = `pln-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pln ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: opts.credits ?? 500_000, sectorNumber: opts.sector ?? 0, alignment: opts.alignment ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "pln-tests");
  await seedShipCatalog(db, "pln-tests");
  await seedPlanetConfig(db, "pln-tests");
});

describe("planets.claim", () => {
  it("claims for 150k + 1 turn with the v1 starting state; alignment gates federation deeds", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id);

    const { player, planet } = await a.caller.planets.claim({ planetId: w.open.id });
    expect(player.credits).toBe(500_000 - 150_000);
    expect(player.turns).toBe(249);
    // Claims from the wild colonize — the season-awards planetsOwned
    // category and the profile card read this counter.
    expect(player.seasonStats.planetsColonized).toBe(1);
    expect(planet).toMatchObject({ ownerPlayerId: a.playerId, population: DEFAULT_PLANET_CONFIG.startPopulation, populationCap: 500, storageCap: 2000 });

    await expect(a.caller.planets.claim({ planetId: w.open.id })).rejects.toMatchObject({ code: "CONFLICT" });

    const unaligned = await enroll(w.id, { sector: 1 });
    await expect(unaligned.caller.planets.claim({ planetId: w.fed.id })).rejects.toMatchObject({
      message: expect.stringContaining("Federation"),
    });
    const citizen = await enroll(w.id, { sector: 1, alignment: 200 });
    const fedClaim = await citizen.caller.planets.claim({ planetId: w.fed.id });
    expect(fedClaim.player.alignment).toBe(200 + 250); // claim reward
  });
});

describe("planets.mine (#584 visited tint)", () => {
  it("marks corp-scope planets visited vs unvisited for the viewing member", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000, sector: 0 });
    await owner.caller.planets.claim({ planetId: w.open.id });
    const { corp } = await owner.caller.corps.create({ name: `Visit ${randomUUID().slice(0, 4)}` });

    // Mate spawns at 0 (visited). Chart sector 2 without standing on owner's 0
    // after we teleport them for the claim — only 2 should read visited.
    const mate = await enroll(w.id, { credits: 2_000_000, sector: 0 });
    await mate.caller.corps.join({ corpId: corp.id });
    const { sectorVisits } = await import("@bbs/db");
    await db.insert(sectorVisits).values({ playerId: mate.playerId, sectorNumber: 2 }).onConflictDoNothing();
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, mate.playerId));
    // Clear the spawn visit so corp planet at 0 is unexplored for this viewer.
    await db.delete(sectorVisits).where(and(eq(sectorVisits.playerId, mate.playerId), eq(sectorVisits.sectorNumber, 0)));
    await mate.caller.planets.claim({ planetId: w.outer.id });

    const mine = await mate.caller.planets.mine({ scope: "corp" });
    const bySector = Object.fromEntries(mine.map((p) => [p.sectorNumber, p]));
    expect(bySector[0]).toMatchObject({ visited: false, ownerHandle: expect.any(String) });
    expect(bySector[2]).toMatchObject({ visited: true });

    const own = await mate.caller.planets.mine({ scope: "player" });
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ sectorNumber: 2, visited: true });
  });
});

describe("planets.build", () => {
  it("walks the v1 cost curve, enforces the citadel gate, and updates caps", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id, { credits: 2_000_000 });
    await a.caller.planets.claim({ planetId: w.open.id });

    const wh1 = await a.caller.planets.build({ planetId: w.open.id, structure: "warehouse" });
    expect(wh1).toMatchObject({ level: 1, cost: 5_000 });
    expect(wh1.planet.storageCap).toBe(4_000); // 2000 + 2000
    const wh2 = await a.caller.planets.build({ planetId: w.open.id, structure: "warehouse" });
    expect(wh2.cost).toBe(9_000); // 5000 × 1.8

    await expect(a.caller.planets.build({ planetId: w.open.id, structure: "citadel" })).rejects.toMatchObject({
      message: expect.stringContaining("level 3"),
    });

    const hab = await a.caller.planets.build({ planetId: w.open.id, structure: "habitat" });
    expect(hab.planet.populationCap).toBe(750);
    expect(structureCost(DEFAULT_PLANET_CONFIG, "citadel", 5)).toBe(400_000); // table sanity
  });

  it("jumps multiple structure levels in one mutation (#587)", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id, { credits: 5_000_000 });
    await a.caller.planets.claim({ planetId: w.open.id });

    const info0 = await a.caller.planets.info({ planetId: w.open.id });
    expect(info0.structureUpgradeLadders?.warehouse?.[0]).toMatchObject({ level: 1, cost: 5_000, cumulativeCost: 5_000 });
    const toL3 = info0.structureUpgradeLadders!.warehouse!.find((s) => s.level === 3)!;
    expect(toL3.cumulativeCost).toBe(
      structureCost(DEFAULT_PLANET_CONFIG, "warehouse", 1) +
        structureCost(DEFAULT_PLANET_CONFIG, "warehouse", 2) +
        structureCost(DEFAULT_PLANET_CONFIG, "warehouse", 3)
    );

    const jump = await a.caller.planets.build({ planetId: w.open.id, structure: "warehouse", toLevel: 3 });
    expect(jump).toMatchObject({ level: 3, cost: toL3.cumulativeCost });
    expect(jump.planet.structures).toMatchObject({ warehouse: 3 });
    expect(jump.planet.storageCap).toBe(2_000 + 3 * 2_000);

    // Single-step path still works from the jumped level.
    const next = await a.caller.planets.build({ planetId: w.open.id, structure: "warehouse" });
    expect(next).toMatchObject({ level: 4, cost: structureCost(DEFAULT_PLANET_CONFIG, "warehouse", 4) });
  });
});

describe("production + storage", () => {
  it("ticks deposit output straight into storage (auto-collect), grow population, pay export credits to the BANK", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id, { credits: 2_000_000, sector: 2 }); // outer region ×1.1
    await a.caller.planets.claim({ planetId: w.outer.id });
    const expected = planetProduction(DEFAULT_PLANET_CONFIG, {
      structures: {},
      population: DEFAULT_PLANET_CONFIG.startPopulation,
      populationCap: 500,
      region: "outer",
    });
    // The claim's first batch is already in storage — nothing to collect.
    const [claimed] = await db.select().from(planets).where(eq(planets.id, w.outer.id));
    expect(claimed!.storage).toEqual(expected);
    expect(claimed!.productionReady).toBe(false);
    await expect(a.caller.planets.collect({ planetId: w.outer.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 5 * 3600_000));

    const [ticked] = await db.select().from(planets).where(eq(planets.id, w.outer.id));
    expect(ticked!.productionReady).toBe(false); // never staged
    expect(ticked!.population).toBeGreaterThan(DEFAULT_PLANET_CONFIG.startPopulation); // growth
    expect(ticked!.dailyOutput).toEqual(expected); // what landed this cycle
    const stored = ticked!.storage as Record<string, number>;
    expect(stored).toEqual({ fuel: expected.fuel * 2, organics: expected.organics * 2, equipment: expected.equipment * 2 });

    const [after] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(after!.bankCredits).toBeGreaterThan(before.bankCredits); // export credits → bank
  });

  it("storage transfers respect the corp policy toggles (C3, finally live)", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.planets.claim({ planetId: w.open.id });
    const { corp } = await owner.caller.corps.create({ name: `Colony ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId: corp.id });

    // Owner deposits 10 fuel (buy some first — no port here, so hand-load cargo).
    const [ownerShip] = await db.select().from(ships).where(and(eq(ships.playerId, owner.playerId), eq(ships.active, true)));
    await db.insert((await import("@bbs/db")).shipCargo).values({ shipId: ownerShip!.id, commodity: "fuel", units: 20, contraband: false });
    await owner.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 20, direction: "deposit" });

    // Member deposit allowed by default policy; withdraw blocked by default.
    const [mateShip] = await db.select().from(ships).where(and(eq(ships.playerId, mate.playerId), eq(ships.active, true)));
    await db.insert((await import("@bbs/db")).shipCargo).values({ shipId: mateShip!.id, commodity: "organics", units: 5, contraband: false });
    await mate.caller.planets.storage({ planetId: w.open.id, commodity: "organics", units: 5, direction: "deposit" });
    await expect(
      mate.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 5, direction: "withdraw" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Flip the toggle → member withdraws.
    await owner.caller.corps.settings({ policies: { storage: { withdraw: true } } });
    const wd = await mate.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 5, direction: "withdraw" });
    expect(wd.cargo.find((c) => c.commodity === "fuel")?.units).toBe(5);
  });

  it("rank bypasses the storage policy on a corpmate's planet (#408) — leader and officer withdraw, members don't", async () => {
    // Lucifer's case: the LEADER does not hold the deed; a corpmate does.
    const w = await planetWorld();
    const leader = await enroll(w.id, { credits: 2_000_000 });
    const { corp } = await leader.caller.corps.create({ name: `Rank ${randomUUID().slice(0, 4)}` });
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.corps.join({ corpId: corp.id });
    await owner.caller.planets.claim({ planetId: w.open.id });
    const officer = await enroll(w.id);
    await officer.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });
    const member = await enroll(w.id);
    await member.caller.corps.join({ corpId: corp.id });
    await db.update(planets).set({ storage: { fuel: 100, organics: 0, equipment: 0 } }).where(eq(planets.id, w.open.id));

    // Default policy: member withdraw is off.
    await expect(
      member.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 5, direction: "withdraw" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await member.caller.planets.info({ planetId: w.open.id })).storagePolicy).toEqual({ deposit: true, withdraw: false });

    // Rank goes through, and the view says so before the tap.
    for (const ranked of [leader, officer]) {
      expect((await ranked.caller.planets.info({ planetId: w.open.id })).storagePolicy).toEqual({ deposit: true, withdraw: true });
      const wd = await ranked.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 5, direction: "withdraw" });
      expect(wd.cargo.find((c) => c.commodity === "fuel")?.units).toBe(5);
    }

    // Rank bypasses deposit-off too.
    await leader.caller.corps.settings({ policies: { storage: { deposit: false } } });
    await expect(
      member.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 1, direction: "deposit" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await officer.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units: 5, direction: "deposit" });
  });

  it("withdraw capacity is EFFECTIVE holds — cargo_compressors + cargo_capacity_bonus, same number the ship screen ships", async () => {
    // Player report 2026-09-27: withdrawals looked capped at bare ship holds.
    const w = await planetWorld();
    const a = await enroll(w.id, { credits: 2_000_000 });
    await a.caller.planets.claim({ planetId: w.open.id });
    await db.update(planets).set({ storage: { fuel: 1_000, organics: 0, equipment: 0 } }).where(eq(planets.id, w.open.id));
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const shipCargo = (await import("@bbs/db")).shipCargo;
    const withdraw = (units: number) =>
      a.caller.planets.storage({ planetId: w.open.id, commodity: "fuel", units, direction: "withdraw" });
    const fuelAboard = async () =>
      (await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship!.id))).reduce((s, l) => s + l.units, 0);

    // Starter scout, bare: 20 holds.
    expect(ship!.holds).toBe(20);
    await expect(withdraw(21)).rejects.toMatchObject({ message: expect.stringContaining("cargo space") });

    // cargo_compressors: +floor(20 × 0.20) = 24.
    await db.update(ships).set({ upgrades: { modules: { cargo_compressors: true } } }).where(eq(ships.id, ship!.id));
    await withdraw(24);
    expect(await fuelAboard()).toBe(24);
    await expect(withdraw(1)).rejects.toMatchObject({ message: expect.stringContaining("cargo space") });
    expect((await a.caller.screens.ship()).cargoCapacity).toBe(24);

    // The Golden Ledger (360 base, +20% signature) with compressors:
    // 360 + floor(360 × 0.20) module + floor(360 × 0.20) ability = 504.
    await db.delete(shipCargo).where(eq(shipCargo.shipId, ship!.id));
    await db.update(ships).set({ classKey: "golden_ledger", holds: 360 }).where(eq(ships.id, ship!.id));
    await withdraw(360); // the old bare-holds ceiling …
    await withdraw(144); // … and every bonus hold past it
    expect(await fuelAboard()).toBe(504);
    await expect(withdraw(1)).rejects.toMatchObject({ message: expect.stringContaining("cargo space") });
    expect((await a.caller.screens.ship()).cargoCapacity).toBe(504);

    // Ability bonus alone (module off): 360 + 72 = 432.
    await db.delete(shipCargo).where(eq(shipCargo.shipId, ship!.id));
    await db.update(ships).set({ upgrades: {} }).where(eq(ships.id, ship!.id));
    await withdraw(432);
    await expect(withdraw(1)).rejects.toMatchObject({ message: expect.stringContaining("cargo space") });
  });
});

describe("planets.rename (v2.0.7 — the mobile ✎ finally has a backend)", () => {
  it("owner renames in person; the domain profanity/shape gate rejects garbage; non-owners are refused", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.open.id });

    const renamed = await owner.caller.planets.rename({ planetId: w.open.id, name: "  Vega's   Folly " });
    expect(renamed.name).toBe("Vega's Folly"); // trimmed + collapsed by THE gate
    const [row] = await db.select().from(planets).where(eq(planets.id, w.open.id));
    expect(row!.name).toBe("Vega's Folly");
    const info = await owner.caller.planets.info({ planetId: w.open.id });
    expect(info.name).toBe("Vega's Folly");

    // Shape gate: charset + length bounds (3-30).
    await expect(owner.caller.planets.rename({ planetId: w.open.id, name: "no❤️emoji" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(owner.caller.planets.rename({ planetId: w.open.id, name: "ab" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(owner.caller.planets.rename({ planetId: w.open.id, name: "a".repeat(31) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    // STRICTLY owner-only: even a corpmate with manage rights may not rename.
    const { corp } = await owner.caller.corps.create({ name: `Namers ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId: corp.id });
    await expect(mate.caller.planets.rename({ planetId: w.open.id, name: "Mutiny Rock" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // Co-location gate — renames happen at the planet, like every mutation.
    const remote = await enroll(w.id, { sector: 2 });
    const unclaimed = await db
      .insert(planets)
      .values({ galaxyId: w.id, sectorNumber: 0, name: "Far Rock", planetType: "terran" })
      .returning();
    await db.update(planets).set({ ownerPlayerId: remote.playerId }).where(eq(planets.id, unclaimed[0]!.id));
    await expect(remote.caller.planets.rename({ planetId: unclaimed[0]!.id, name: "Remote Rock" })).rejects.toMatchObject({
      message: expect.stringContaining("at the planet"),
    });
  });
});

describe("planets.info — v2.0.7 wire fields (config numbers + storage policy)", () => {
  it("exposes starbaseCost/structureMaxLevel/tradingPostRules and per-caller storage policy", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.planets.claim({ planetId: w.open.id });

    const asOwner = await owner.caller.planets.info({ planetId: w.open.id });
    expect(asOwner.starbaseCost).toBe(DEFAULT_PLANET_CONFIG.starbaseCost);
    expect(asOwner.structureMaxLevel).toBe(DEFAULT_PLANET_CONFIG.structureMaxLevel);
    expect(asOwner.storagePolicy).toEqual({ deposit: true, withdraw: true });
    expect(asOwner.tradingPostRules.buildCost).toBeGreaterThan(0);
    expect(asOwner.tradingPostRules.maxLevel).toBeGreaterThan(0);

    // Stranger: no storage rights at all.
    const stranger = await enroll(w.id);
    const asStranger = await stranger.caller.planets.info({ planetId: w.open.id });
    expect(asStranger.storagePolicy).toEqual({ deposit: false, withdraw: false });

    // Corp member: the C3 defaults (deposit yes, withdraw no), live-flippable.
    const { corp } = await owner.caller.corps.create({ name: `Policy ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId: corp.id });
    const asMate = await mate.caller.planets.info({ planetId: w.open.id });
    expect(asMate.storagePolicy).toEqual({ deposit: true, withdraw: false });
    await owner.caller.corps.settings({ policies: { storage: { withdraw: true } } });
    const asMateAfter = await mate.caller.planets.info({ planetId: w.open.id });
    expect(asMateAfter.storagePolicy).toEqual({ deposit: true, withdraw: true });
  });
});

describe("landing + transfer + starbase", () => {
  it("landed ships hide from the sector view and are combat-protected; moving launches", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.planets.claim({ planetId: w.open.id });
    await owner.caller.planets.land({ planetId: w.open.id });

    const watcher = await enroll(w.id);
    const view = await watcher.caller.nav.sector();
    expect(view.sector.players).toEqual([]); // landed = hidden

    await expect(watcher.caller.combat.initiate({ targetPlayerId: owner.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("landed"),
    });
  });

  it("a landed captain who attacks is launched first — no striking from behind the shield (#407)", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.planets.claim({ planetId: w.open.id });
    await owner.caller.planets.land({ planetId: w.open.id });
    const target = await enroll(w.id);
    // Overwhelming attacker, so the SAME hull survives to be checked (a lost
    // fight would swap in a fresh, never-landed starter and prove nothing).
    const [before] = await db.select().from(ships).where(and(eq(ships.playerId, owner.playerId), eq(ships.active, true)));
    expect(before!.landedOnPlanet).toBe(w.open.id);
    expect((await owner.caller.nav.sector()).sector.viewerLandedOn).toMatchObject({ planetId: w.open.id });
    expect((await target.caller.nav.sector()).sector.viewerLandedOn).toBeNull();
    await db.update(ships).set({ fighters: 50_000, shields: 50_000 }).where(eq(ships.id, before!.id));

    await owner.caller.combat.initiate({ targetPlayerId: target.playerId });
    const [ship] = await db.select().from(ships).where(eq(ships.id, before!.id));
    expect(ship!.landedOnPlanet).toBeNull();
    expect((await owner.caller.nav.sector()).sector.viewerLandedOn).toBeNull();
    const view = await target.caller.nav.sector();
    expect(view.sector.players.map((p: { id?: string; playerId?: string }) => p.id ?? p.playerId)).toContain(owner.playerId);
  });

  it("B3: transfers are corp-internal only", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.planets.claim({ planetId: w.open.id });
    const stranger = await enroll(w.id);
    await expect(
      owner.caller.planets.transfer({ planetId: w.open.id, targetPlayerId: stranger.playerId })
    ).rejects.toMatchObject({ message: expect.stringContaining("corp") });

    const { corp } = await owner.caller.corps.create({ name: `Deeds ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId: corp.id });
    await owner.caller.planets.transfer({ planetId: w.open.id, targetPlayerId: mate.playerId });
    const [row] = await db.select().from(planets).where(eq(planets.id, w.open.id));
    expect(row!.ownerPlayerId).toBe(mate.playerId);
  });
});

/**
 * Audit provenance: `claimed_at` used to be the only ownership timestamp on
 * the row, and neither transfer nor capture touched it — so a planet that had
 * changed hands reported the ORIGINAL claim time beside the CURRENT owner,
 * and matching that against PlanetClaimed named the wrong captain.
 */
describe("planet ownership provenance", () => {
  it("a claim stamps acquired_* and the anchor event carries the claimant's ID, not just a handle", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id);
    await a.caller.planets.claim({ planetId: w.open.id });

    const [row] = await db.select().from(planets).where(eq(planets.id, w.open.id));
    expect(row!.acquiredVia).toBe("claim");
    expect(row!.acquiredFromPlayerId).toBeNull();
    expect(row!.acquiredAt?.getTime()).toBe(row!.claimedAt?.getTime());

    const [claimer] = await db.select().from(players).where(eq(players.id, a.playerId));
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, w.id));
    const claimed = events.find((e) => e.eventType === "PlanetClaimed");
    expect(claimed?.payload).toMatchObject({ playerId: a.playerId, handle: claimer!.handle });
    expect(claimed?.payload).not.toHaveProperty("sectorNumber"); // #338: public row carries no location
  });

  it("a transferred planet reports the NEW owner, via='transfer' and the previous owner — claimed_at stays first-claim", async () => {
    const w = await planetWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    await owner.caller.planets.claim({ planetId: w.open.id });
    const [afterClaim] = await db.select().from(planets).where(eq(planets.id, w.open.id));

    const { corp } = await owner.caller.corps.create({ name: `Deeds ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId: corp.id });
    await owner.caller.planets.transfer({ planetId: w.open.id, targetPlayerId: mate.playerId });

    const [row] = await db.select().from(planets).where(eq(planets.id, w.open.id));
    expect(row!.ownerPlayerId).toBe(mate.playerId);
    expect(row!.acquiredVia).toBe("transfer");
    expect(row!.acquiredFromPlayerId).toBe(owner.playerId);
    // claimed_at is honestly "when it was first taken from the wild"…
    expect(row!.claimedAt?.getTime()).toBe(afterClaim!.claimedAt?.getTime());
    // …and acquired_at is what describes the CURRENT holder.
    expect(row!.acquiredAt!.getTime()).toBeGreaterThanOrEqual(afterClaim!.acquiredAt!.getTime());

    const [from] = await db.select().from(players).where(eq(players.id, owner.playerId));
    const [to] = await db.select().from(players).where(eq(players.id, mate.playerId));
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, w.id));
    const transferred = events.find((e) => e.eventType === "PlanetTransferred");
    expect(transferred?.payload).toMatchObject({
      to: mate.playerId,
      from: owner.playerId,
      fromHandle: from!.handle,
      toHandle: to!.handle,
    });
  });

  it("starbases require six maxed structures, 1.5M, one per player", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id, { credits: 5_000_000 });
    await a.caller.planets.claim({ planetId: w.open.id });
    await expect(a.caller.planets.buildStarbase({ planetId: w.open.id })).rejects.toMatchObject({
      message: expect.stringContaining("level 5"),
    });
    await db
      .update(planets)
      .set({ structures: { warehouse: 5, habitat: 5, factory: 5, shield: 5, barracks: 5, citadel: 5 } })
      .where(eq(planets.id, w.open.id));
    const built = await a.caller.planets.buildStarbase({ planetId: w.open.id });
    expect(built.planet.isStarbase).toBe(true);
    expect(built.player.credits).toBe(5_000_000 - 150_000 - 1_500_000);
  });

  it("buildStarbase awards planets XP (#585)", async () => {
    const w = await planetWorld();
    const a = await enroll(w.id, { credits: 5_000_000 });
    await a.caller.planets.claim({ planetId: w.open.id });
    await db
      .update(planets)
      .set({ structures: { warehouse: 5, habitat: 5, factory: 5, shield: 5, barracks: 5, citadel: 5 } })
      .where(eq(planets.id, w.open.id));
    const progression = await getProgressionConfig(db, w.id);
    const multiplier = await getXpMultiplier(db, w.id);
    const expected = awardXp(structureBuildXp(DEFAULT_PLANET_CONFIG, "starbase", 1), "planets", progression, multiplier);
    const [before] = await db.select().from(players).where(eq(players.id, a.playerId));
    const built = await a.caller.planets.buildStarbase({ planetId: w.open.id });
    expect(built.planet.isStarbase).toBe(true);
    const [after] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(after!.xp).toBe(before!.xp + expected);
  });
});
