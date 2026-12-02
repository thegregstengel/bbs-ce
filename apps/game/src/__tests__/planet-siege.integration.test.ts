/**
 * Planet siege & capture (walkthrough item 22) over real Postgres — raids
 * (v1 formulas, hull-model losses), the corp/truce/PvP gates, and the
 * capture-transfers-everything path incl. starbase, trading post, and
 * landed-ship launch.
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
  shipCargo,
  ships,
  tradingPosts,
  type Db,
} from "@bbs/db";
import { DEFAULT_PLANET_CONFIG, DEFAULT_SHIP_CATALOG } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPlanet, capturePlanet } from "../repos/planets.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const VOLUMES = { fuel: 1, organics: 1, equipment: 2 };
const config = DEFAULT_PLANET_CONFIG;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** rng forcing the outcome: 0 → jitter −0.02 then a winning roll; ~1 → losing roll. */
const winRng = () => 0;
const loseRng = () => 0.999999;

async function siegeWorld(opts: { pvpEnabled?: boolean } = {}) {
  const id = `sgw-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 2,
    seed: "s",
    pvpEnabled: opts.pvpEnabled ?? true,
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId: id, sectorNumber: 0, name: `Siege-${randomUUID().slice(0, 4)}`, planetType: "terran" })
    .returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, opts: { credits?: number } = {}) {
  const uid = `sgw-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Sgw ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: opts.credits ?? 500_000, sectorNumber: 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function activeShipOf(playerId: string) {
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return ship!;
}

/** Claim + drop the fresh-claim truce so hostile actions are testable. */
async function claimAndOpen(owner: Awaited<ReturnType<typeof enroll>>, planetId: string) {
  await owner.caller.planets.claim({ planetId });
  await db.update(planets).set({ truceUntil: null }).where(eq(planets.id, planetId));
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "sgw-tests");
  await seedShipCatalog(db, "sgw-tests");
  await seedPlanetConfig(db, "sgw-tests");
});

describe("planets.attack gates", () => {
  it("blocks truce (fresh claim), own planet, corp-on-corp, unclaimed, and immune attackers", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);

    // Unclaimed planets are claimed, not besieged.
    await expect(attacker.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("claimed"),
    });

    await owner.caller.planets.claim({ planetId: w.planet.id });
    // Fresh claim ⇒ claim truce (claimTruceHours) blocks the raid.
    await expect(attacker.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("truce"),
    });
    await db.update(planets).set({ truceUntil: null }).where(eq(planets.id, w.planet.id));

    // Your own planet is not a target.
    await expect(owner.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("your own planet"),
    });

    // Corp-on-corp is blocked: corpmates cannot raid each other's planets.
    const { corp } = await owner.caller.corps.create({ name: `Siege ${randomUUID().slice(0, 4)}` });
    await attacker.caller.corps.join({ corpId: corp.id });
    await expect(attacker.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("your own corporation"),
    });
    await expect(attacker.caller.planets.capture({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("your own corporation"),
    });
    await attacker.caller.corps.leave();

    // PvP-immune attackers cannot open a siege.
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 60_000) })
      .where(eq(players.id, attacker.playerId));
    await expect(attacker.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("immunity"),
    });
  });

  it("refuses sieges in PvP-disabled galaxies", async () => {
    const w = await siegeWorld({ pvpEnabled: false });
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    await expect(attacker.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("PvP is disabled"),
    });
    await expect(attacker.caller.planets.capture({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("PvP is disabled"),
    });
  });
});

describe("planets.attack — raid WIN", () => {
  it("steals 25% of storage (holds-capped), 10% of the owner's WALLET capped 5,000 (never bank), halves the garrison", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id, { credits: 500_000 });
    const attacker = await enroll(w.id, { credits: 500_000 });
    await claimAndOpen(owner, w.planet.id);
    await db
      .update(planets)
      .set({ storage: { fuel: 100, organics: 40, equipment: 30 }, garrison: 10 })
      .where(eq(planets.id, w.planet.id));
    await db.update(players).set({ bankCredits: 77_777 }).where(eq(players.id, owner.playerId));
    const ship = await activeShipOf(attacker.playerId);
    await db.update(ships).set({ fighters: 200, shields: 150, torps: 0, hull: 100, holds: 100 }).where(eq(ships.id, ship.id));

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });

    expect(r.won).toBe(true);
    expect(r.loot).toEqual({ fuel: 25, organics: 10, equipment: 7 });
    expect(r.lootCredits).toBe(5_000); // min(floor(350k × 0.10), 5000)
    expect(r.garrisonBefore).toBe(10);
    expect(r.garrison).toBe(5); // halved, floored
    expect(r.shipDestroyed).toBe(false);
    expect(r.losses.hullDamage).toBe(0); // win damage never spills

    const [planet] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(planet!.storage).toEqual({ fuel: 75, organics: 30, equipment: 23 });
    expect(planet!.garrison).toBe(5);
    expect(planet!.ownerPlayerId).toBe(owner.playerId); // raids never transfer ownership

    const lots = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    expect(Object.fromEntries(lots.map((l) => [l.commodity, l.units]))).toEqual({ fuel: 25, organics: 10, equipment: 7 });

    const [ownerRow] = await db.select().from(players).where(eq(players.id, owner.playerId));
    expect(ownerRow!.credits).toBe(350_000 - 5_000); // wallet bled
    expect(ownerRow!.bankCredits).toBe(77_777); // bank untouched
    expect(r.player.credits).toBe(500_000 + 5_000);
    expect(r.player.turns).toBe(249); // 1 turn
  });

  it("caps loot by the attacker's free holds (greedy, equipment double volume)", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    await db
      .update(planets)
      .set({ storage: { fuel: 100, organics: 100, equipment: 100 }, garrison: 0 })
      .where(eq(planets.id, w.planet.id));
    const ship = await activeShipOf(attacker.playerId);
    await db.update(ships).set({ fighters: 200, shields: 150, torps: 0, hull: 100, holds: 40 }).where(eq(ships.id, ship.id));

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });
    // Free 40: fuel 25 → organics 15 → no room for equipment.
    expect(r.loot).toEqual({ fuel: 25, organics: 15 });
  });

  it("raider-line raid_loot_bonus (blood_talon +15%) fattens storage loot AND the wallet skim", async () => {
    const w = await siegeWorld();
    // 190k − the 150k claim leaves a 40k wallet: the boosted skim (4,600)
    // stays under the 5,000 cap so the bonus is observable.
    const owner = await enroll(w.id, { credits: 190_000 });
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    await db
      .update(planets)
      .set({ storage: { fuel: 100 }, garrison: 0 })
      .where(eq(planets.id, w.planet.id));
    const ship = await activeShipOf(attacker.playerId);
    await db
      .update(ships)
      .set({ classKey: "blood_talon", fighters: 200, shields: 150, torps: 0, hull: 100, holds: 100 })
      .where(eq(ships.id, ship.id));

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });
    expect(r.won).toBe(true);
    expect(r.loot).toEqual({ fuel: 28 }); // floor(100 × 0.25 × 1.15) vs 25 unboosted
    expect(r.lootCredits).toBe(4_600); // floor(40,000 × 0.10 × 1.15) — under the 5,000 cap
  });
});

describe("planets.attack — raid DEFEAT (hull model)", () => {
  it("costs ALL fighters, strips shields, spills the excess to hull ×1.5; garrison −20%", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    await db.update(planets).set({ garrison: 100_000 }).where(eq(planets.id, w.planet.id));
    const ship = await activeShipOf(attacker.playerId);
    await db.update(ships).set({ fighters: 50, shields: 100, torps: 0, hull: 100 }).where(eq(ships.id, ship.id));

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: loseRng,
    });

    expect(r.won).toBe(false);
    // damage = max(100, floor((100+100) × 0.75)) = 150 → shields 100 gone,
    // overflow 50 spills ×1.5 = 75 hull.
    expect(r.losses).toEqual({ fighters: 50, shields: 100, hullDamage: 75 });
    expect(r.shipDestroyed).toBe(false);
    expect(r.garrison).toBe(80_000);

    const [after] = await db.select().from(ships).where(eq(ships.id, ship.id));
    expect(after).toMatchObject({ fighters: 0, shields: 0, hull: 25 });
    expect(r.player.turns).toBe(249); // the raid still costs its turn
  });

  it("destroys the ship at hull 0 — escape pod flow fires (#115), turns wiped", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    await db.update(planets).set({ garrison: 100_000 }).where(eq(planets.id, w.planet.id));
    const ship = await activeShipOf(attacker.playerId);
    await db.update(ships).set({ fighters: 10, shields: 0, torps: 0, hull: 30 }).where(eq(ships.id, ship.id));

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: loseRng,
    });

    // damage = max(0, floor(30 × 0.75)) = 22 → overflow 22 × 1.5 = 33 ≥ 30 hull.
    expect(r.shipDestroyed).toBe(true);
    expect(r.losses.hullDamage).toBe(30);

    const gone = await db.select().from(ships).where(eq(ships.id, ship.id));
    expect(gone).toHaveLength(0);
    const [pilot] = await db.select().from(players).where(eq(players.id, attacker.playerId));
    expect(pilot!.turns).toBe(0); // death costs the day
    expect(pilot!.podChoice).toBeNull(); // no starbase → auto branch
    expect(pilot!.sectorNumber).toBe(0); // Sector 0 respawn
    expect((pilot!.stats as Record<string, number>).deaths).toBe(1); // 2026-10-08: every destruction is a death
    const replacement = await db.select().from(ships).where(eq(ships.playerId, attacker.playerId));
    expect(replacement).toHaveLength(1); // free SS Starter granted
    expect(replacement[0]!.active).toBe(true);
  });
});

describe("planets.capture", () => {
  it("requires garrison EXACTLY 0", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    await db.update(planets).set({ garrison: 1 }).where(eq(planets.id, w.planet.id));
    await expect(attacker.caller.planets.capture({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("garrison still stands"),
    });
  });

  it("transfers EVERYTHING intact (structures, storage, population, starbase, trading post), launches the old owner's landed ships, starts the 24h truce", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id, { credits: 2_000_000 });
    const attacker = await enroll(w.id, { credits: 2_000_000 });
    await claimAndOpen(owner, w.planet.id);
    const maxed = { warehouse: 5, habitat: 5, factory: 5, shield: 5, barracks: 5, citadel: 5 };
    await db
      .update(planets)
      .set({
        garrison: 0,
        structures: maxed,
        storage: { fuel: 500, organics: 250, equipment: 125 },
        population: 1_234,
        isStarbase: true,
      })
      .where(eq(planets.id, w.planet.id));
    const [post] = await db.insert(tradingPosts).values({ galaxyId: w.id, planetId: w.planet.id, level: 3 }).returning();
    await owner.caller.planets.land({ planetId: w.planet.id });

    // The attacker ALREADY owns a starbase — capture may push past the BUILD cap.
    const [second] = await db
      .insert(planets)
      .values({
        galaxyId: w.id,
        sectorNumber: 1,
        name: "Home",
        planetType: "terran",
        ownerPlayerId: attacker.playerId,
        isStarbase: true,
        structures: maxed,
      })
      .returning();

    const before = Date.now();
    const r = await attacker.caller.planets.capture({ planetId: w.planet.id });
    expect(r.previousOwnerId).toBe(owner.playerId);
    expect(r.launchedShips).toBe(1);
    expect(r.player.turns).toBe(249);

    const [planet] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(planet!.ownerPlayerId).toBe(attacker.playerId);
    expect(planet!.structures).toEqual(maxed);
    expect(planet!.storage).toEqual({ fuel: 500, organics: 250, equipment: 125 });
    expect(planet!.population).toBe(1_234);
    expect(planet!.isStarbase).toBe(true); // spoils of war — past the build cap, allowed
    const truceMs = planet!.truceUntil!.getTime() - before;
    expect(truceMs).toBeGreaterThan(23.9 * 3600_000);
    expect(truceMs).toBeLessThanOrEqual(24 * 3600_000 + 60_000);

    // Trading post rides the planet row (ownership derives from the owner).
    const [tp] = await db.select().from(tradingPosts).where(eq(tradingPosts.id, post!.id));
    expect(tp!.planetId).toBe(w.planet.id);

    // The dispossessed owner's landed ship was launched into the sector.
    const ownerShip = await activeShipOf(owner.playerId);
    expect(ownerShip.landedOnPlanet).toBeNull();

    // Building ANOTHER starbase is still capped (the cap gates building only).
    await db
      .update(planets)
      .set({ ownerPlayerId: attacker.playerId, isStarbase: false })
      .where(eq(planets.id, second!.id));
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, attacker.playerId)); // fly to it
    await expect(attacker.caller.planets.buildStarbase({ planetId: second!.id })).rejects.toMatchObject({
      message: expect.stringContaining("One Starbase"),
    });

    // Post-capture truce now blocks immediate counter-raids.
    await expect(owner.caller.planets.attack({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("truce"),
    });

    // Public capture event + private report to the old owner.
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, w.id));
    const captured = events.find((e) => e.eventType === "PlanetCaptured");
    expect(captured?.playerId).toBeNull(); // public
    expect(captured?.payload).not.toHaveProperty("sectorNumber"); // #338: location stays secret
    const lost = events.find((e) => e.eventType === "PlanetLost");
    expect(lost?.playerId).toBe(owner.playerId); // private
    expect(lost?.payload).toHaveProperty("sectorNumber"); // the dispossessed owner keeps it

    // Audit provenance: the row itself now says how the captor got it, so a
    // captured planet stops reporting the original claim time beside the new
    // owner (claimed_at means "first claimed" and is not re-stamped).
    expect(planet!.acquiredVia).toBe("capture");
    expect(planet!.acquiredFromPlayerId).toBe(owner.playerId);
    expect(planet!.acquiredAt!.getTime()).toBeGreaterThanOrEqual(planet!.claimedAt!.getTime());
  });
});

describe("planets.info", () => {
  it("shows hostile viewers the EXACT garrison and the attackable window", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const attacker = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await db.update(planets).set({ garrison: 42, structures: { shield: 2 } }).where(eq(planets.id, w.planet.id));

    // Truce still running (fresh claim): visible but not attackable.
    const truced = await attacker.caller.planets.info({ planetId: w.planet.id });
    expect(truced.garrison).toBe(42);
    expect(truced.truceActive).toBe(true);
    expect(truced.attackable).toBe(false);

    await db.update(planets).set({ truceUntil: null }).where(eq(planets.id, w.planet.id));
    const info = await attacker.caller.planets.info({ planetId: w.planet.id });
    expect(info.garrison).toBe(42); // exact count — v1 showed attackers the number
    expect(info.attackable).toBe(true);
    expect(info.isOwner).toBe(false);
    expect(info.ownerHandle).toBeTruthy();

    const own = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(own.isOwner).toBe(true);
    expect(own.attackable).toBe(false);
    expect(own.nextUpgradeCosts.warehouse).toBe(5_000);
    expect(own.nextUpgradeCosts.shield).toBe(40_000); // level 3: 10k × 2²
  });
});

describe("planet raid defender messaging (#614)", () => {
  it("names the attacker on the owner's report and fans a corp-mate copy", async () => {
    const w = await siegeWorld();
    const owner = await enroll(w.id);
    const mate = await enroll(w.id);
    const attacker = await enroll(w.id);
    await claimAndOpen(owner, w.planet.id);
    const { corp } = await owner.caller.corps.create({ name: `Raid ${randomUUID().slice(0, 4)}` });
    await mate.caller.corps.join({ corpId: corp.id });
    await db.update(planets).set({ garrison: 10 }).where(eq(planets.id, w.planet.id));
    const ship = await activeShipOf(attacker.playerId);
    await db.update(ships).set({ fighters: 200, shields: 150, torps: 0, hull: 100, holds: 100 }).where(eq(ships.id, ship.id));

    const [attackerRow] = await db.select().from(players).where(eq(players.id, attacker.playerId));
    await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: w.planet.id,
      config,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });

    const ownerReports = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, owner.playerId), eq(outboxEvents.eventType, "PlanetRaidReport")));
    expect(ownerReports).toHaveLength(1);
    expect(ownerReports[0]!.payload).toMatchObject({
      role: "defender",
      attackerId: attacker.playerId,
      attackerHandle: attackerRow!.handle,
      won: true,
    });
    expect(ownerReports[0]!.payload).not.toHaveProperty("corpId");

    const mateReports = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, mate.playerId), eq(outboxEvents.eventType, "PlanetRaidReport")));
    expect(mateReports).toHaveLength(1);
    expect(mateReports[0]!.payload).toMatchObject({
      role: "corp",
      attackerId: attacker.playerId,
      attackerHandle: attackerRow!.handle,
      planetId: w.planet.id,
    });
  });
});
