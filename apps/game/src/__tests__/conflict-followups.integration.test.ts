/**
 * Conflict follow-ups — the six the staging playtest found that #213 left on
 * the table.
 *
 * 1. An immune captain's WALLET was still skimmed 5,000cr per planet raid.
 *    (The planet itself stays attackable — ruling in planets.requireHostileGates.)
 * 2. The escape pod was a free, turn-less teleport: garage → switch → cash the
 *    pod and relocate at full strength for nothing.
 * 3. `combat.pending` reported encounters from sectors the captain had left,
 *    and `confirm` could not clear them — an un-dismissable prompt for the
 *    whole TTL.
 * 4. Immunity protected a losing AGGRESSOR but not a winning DEFENDER.
 * 5. The attacker was shown the VICTIM's second-person pod message.
 * 6. The planet-siege WIN branch wrote `hull: spill.hull` without consulting
 *    `spill.destroyed`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  npcs,
  pendingCombat,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  COMBAT_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PLANET_CONFIG,
  DEFAULT_SHIP_CATALOG,
  initialPortStock,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPlanet } from "../repos/planets.js";
import { initiateCombat } from "../repos/combat.js";
import { destroyShipAndEjectPod } from "../repos/destruction.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const VOLUMES = { fuel: 1, organics: 1, equipment: 2 };
const planetConfig = DEFAULT_PLANET_CONFIG;
/** rng forcing the outcome: 0 → a winning siege roll; ~1 → a losing one. */
const winRng = () => 0;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/**
 * Sector 0 is PvP-legal and carries a stardock (Federation shipyard, so
 * `ship.switch`/`ship.buy` are reachable); sectors 5 and 9 are empty middle
 * space.
 */
async function world(opts: { shipyard?: boolean } = {}) {
  const id = `cfu-${randomUUID().slice(0, 8)}`;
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
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 5, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 9, gridX: 2, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  if (opts.shipyard) {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: 0, name: archetype.name, archetype: "stardock" })
      .returning();
    await db
      .insert(portStock)
      .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  }
  return id;
}

async function enroll(galaxyId: string, opts: { sector?: number; credits?: number } = {}) {
  const uid = `cfu-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cfu ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: opts.credits ?? 1_000_000, sectorNumber: opts.sector ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function playerRow(playerId: string) {
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return row!;
}

async function activeShipOf(playerId: string) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return ship!;
}

async function armShip(playerId: string, stats: Partial<typeof ships.$inferInsert>) {
  const ship = await activeShipOf(playerId);
  await db.update(ships).set(stats).where(eq(ships.id, ship.id));
  return ship.id;
}

/** An owned, truce-free planet in sector 0 so hostile actions are testable. */
async function ownedPlanet(galaxyId: string, ownerPlayerId: string, over: Partial<typeof planets.$inferInsert> = {}) {
  const [planet] = await db
    .insert(planets)
    .values({
      galaxyId,
      sectorNumber: 0,
      name: `Cfu-${randomUUID().slice(0, 4)}`,
      planetType: "terran",
      ownerPlayerId,
      truceUntil: null,
      ...over,
    })
    .returning();
  return planet!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "cfu-tests");
  await seedShipCatalog(db, "cfu-tests");
  await seedPlanetConfig(db, "cfu-tests");
});

// ── 1. Immunity reaches the captain, not the territory ──────────────────────

describe("a raid cannot pick an immune captain's pocket", () => {
  it("skips the wallet skim entirely while the owner is immune", async () => {
    const g = await world();
    const owner = await enroll(g, { credits: 400_000 });
    const attacker = await enroll(g);
    const planet = await ownedPlanet(g, owner.playerId, {
      storage: { fuel: 100 },
      garrison: 10,
    });
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 60 * 60_000) })
      .where(eq(players.id, owner.playerId));
    await armShip(attacker.playerId, { fighters: 200, shields: 150, torps: 0, hull: 100, holds: 100 });

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: planet.id,
      config: planetConfig,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });

    expect(r.won).toBe(true);
    expect(r.lootCredits).toBe(0); // the 5,000cr-per-raid bleed
    expect((await playerRow(owner.playerId)).credits).toBe(400_000);

    // TERRITORY is still fair game — the raid itself succeeded, storage was
    // looted and the garrison halved. Immunity is a personal shield, not a
    // parking permit for assets (see planets.requireHostileGates).
    expect(r.loot).toEqual({ fuel: 25 });
    expect(r.garrison).toBe(5);
    const [after] = await db.select().from(planets).where(eq(planets.id, planet.id));
    expect(after!.storage).toEqual({ fuel: 75 });
  });

  it("still bleeds the wallet the moment the window lapses — the shield is not a permanent exemption", async () => {
    const g = await world();
    const owner = await enroll(g, { credits: 400_000 });
    const attacker = await enroll(g);
    const planet = await ownedPlanet(g, owner.playerId, { storage: { fuel: 100 }, garrison: 10 });
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() - 5 * 60_000) }) // already expired
      .where(eq(players.id, owner.playerId));
    await armShip(attacker.playerId, { fighters: 200, shields: 150, torps: 0, hull: 100, holds: 100 });

    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: planet.id,
      config: planetConfig,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });
    expect(r.lootCredits).toBe(5_000); // capped skim, as normal
    expect((await playerRow(owner.playerId)).credits).toBe(395_000);
  });

  it("DOCUMENTS THE RULING: an immune owner's starbase can still be besieged and taken", async () => {
    const g = await world();
    const owner = await enroll(g, { credits: 400_000 });
    const attacker = await enroll(g);
    const planet = await ownedPlanet(g, owner.playerId, { garrison: 0, isStarbase: true });
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 2 * 3600_000) })
      .where(eq(players.id, owner.playerId));

    // Deliberate: territory has its OWN protection clock (planets.truceUntil).
    // Wiring the personal 2-minute/2-hour shield into it would let one
    // contract freeze every asset its holder owns.
    const r = await attacker.caller.planets.capture({ planetId: planet.id });
    expect(r.previousOwnerId).toBe(owner.playerId);
  });
});

// ── 6. The win branch honours the destruction verdict ───────────────────────

describe("a siege WIN still runs the one destruction path", () => {
  it("destroys a hull the win attrition kills instead of persisting a hull-0 ship", async () => {
    const g = await world();
    const owner = await enroll(g, { credits: 400_000 });
    const attacker = await enroll(g);
    const planet = await ownedPlanet(g, owner.playerId, { storage: { fuel: 100 }, garrison: 10 });
    const shipId = await armShip(attacker.playerId, { fighters: 200, shields: 100, torps: 0, hull: 100, holds: 100 });

    // Today's validated knobs make win damage ≤ shields, so this branch cannot
    // spill. Push winShieldAttritionRate past its validated [0, 1] to prove the
    // code — not the config — is what keeps a hull-0 undestroyed row off disk.
    const overdriven = {
      ...planetConfig,
      siege: { ...planetConfig.siege, winShieldAttritionRate: 50 },
    };
    const r = await attackPlanet(db, {
      playerId: attacker.playerId,
      planetId: planet.id,
      config: overdriven,
      volumes: VOLUMES,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: winRng,
    });

    expect(r.won).toBe(true);
    expect(r.shipDestroyed).toBe(true);
    // The hull is GONE, not sitting at 0 with no pod and no delete.
    expect(await db.select().from(ships).where(eq(ships.id, shipId))).toHaveLength(0);
    const pilot = await playerRow(attacker.playerId);
    expect(pilot.turns).toBe(0); // death costs the day
    // The pod ran: no starbase ⇒ auto branch, Sector 0 with a free starter.
    expect(pilot.podChoice).toBeNull();
    expect((pilot.stats as Record<string, number>).deaths).toBe(1); // the siege's own stats write must not clobber it
    const replacement = await db.select().from(ships).where(eq(ships.playerId, attacker.playerId));
    expect(replacement).toHaveLength(1);
    expect(replacement[0]!.active).toBe(true);
  });
});

// ── 2. The escape pod is a respawn, not a teleport ──────────────────────────

/** Destroy the player's active hull through the production path. */
async function killIntoPod(playerId: string) {
  const player = await playerRow(playerId);
  const ship = await activeShipOf(playerId);
  await db.transaction(async (tx) => {
    await destroyShipAndEjectPod(tx as never, { player, shipId: ship.id, cause: "test" });
  });
}

describe("a drifting escape pod holds no hull", () => {
  it("refuses ship.switch and ship.buy until the pod is cashed", async () => {
    const g = await world({ shipyard: true });
    const p = await enroll(g, { sector: 0, credits: 1_000_000 });
    await ownedPlanet(g, p.playerId, { isStarbase: true, sectorNumber: 9 });
    // A reserve hull in the garage — the exploit needed one.
    const [reserve] = await db
      .insert(ships)
      .values({ playerId: p.playerId, classKey: "nebula_merchant", name: "Reserve", active: false, holds: 20, shields: 10, fighters: 10, torps: 0, hull: 50 })
      .returning();

    await killIntoPod(p.playerId);
    const dead = await playerRow(p.playerId);
    expect(dead.podChoice).not.toBeNull(); // starbase + garage ⇒ the choice branch

    // THE exploit: board a reserve hull, THEN cash the pod as a free warp.
    await expect(p.caller.ship.switch({ shipId: reserve!.id })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("escape pod"),
    });
    // Buying one is the same hole with a price tag.
    await expect(p.caller.ship.buy({ classKey: "nebula_merchant" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("escape pod"),
    });

    // Nothing was activated behind the pod.
    const owned = await db.select().from(ships).where(eq(ships.playerId, p.playerId));
    expect(owned.filter((s) => s.active)).toHaveLength(0);

    // And the pod still resolves normally — this is a gate, not a wedge.
    const resolved = await p.caller.combat.choosePodDestination({ destination: "starbase" });
    expect(resolved.player.sectorNumber).toBe(9);
    expect((await playerRow(p.playerId)).podChoice).toBeNull();
    // Once resolved, the garage works again.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, p.playerId));
    const switched = await p.caller.ship.switch({ shipId: reserve!.id });
    expect(switched.id).toBe(reserve!.id);
  });

  it("resolves a pod without violating ships_one_active when a hull is somehow already active", async () => {
    const g = await world({ shipyard: true });
    const p = await enroll(g, { sector: 0 });
    await ownedPlanet(g, p.playerId, { isStarbase: true, sectorNumber: 9 });
    const reserves = await db
      .insert(ships)
      .values([
        { playerId: p.playerId, classKey: "nebula_merchant", name: "R1", active: false, holds: 20, shields: 10, fighters: 10, torps: 0, hull: 50 },
        { playerId: p.playerId, classKey: "nebula_merchant", name: "R2", active: false, holds: 20, shields: 10, fighters: 10, torps: 0, hull: 50 },
      ])
      .returning();

    await killIntoPod(p.playerId);
    // Simulate the state the old switch hole could reach: a live hull AND an
    // outstanding pod. Unconditionally flipping active on survivors[0] used to
    // hit the partial unique index here and wedge the player on a 500.
    await db.update(ships).set({ active: true }).where(eq(ships.id, reserves[1]!.id));

    const resolved = await p.caller.combat.choosePodDestination({ destination: "sector0" });
    expect(resolved.ship.id).toBe(reserves[1]!.id); // the live hull wins, no second activation
    const owned = await db.select().from(ships).where(eq(ships.playerId, p.playerId));
    expect(owned.filter((s) => s.active)).toHaveLength(1);
  });
});

// ── 3. A pending encounter is only reported where it happened ───────────────

describe("combat.pending only reports contacts that are still here", () => {
  it("returns null and CLEARS the row once the captain has walked away", async () => {
    const g = await world();
    const p = await enroll(g, { sector: 5 });
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: g,
        sectorNumber: 5,
        npcType: "TRADER",
        name: "Drifting Hauler",
        tier: 1,
        alive: true,
        stats: { fighters: 1, shields: 1, torps: 0 },
      })
      .returning();
    await db.insert(pendingCombat).values({
      playerId: p.playerId,
      npcId: npc!.id,
      seed: 4242,
      expiresAt: new Date(Date.now() + 600_000),
    });

    // While the captain is with it, the prompt is real.
    expect(await p.caller.combat.pending()).toMatchObject({ npcId: npc!.id });

    // Walk away — the pending row survives movement by design.
    await db.update(players).set({ sectorNumber: 9 }).where(eq(players.id, p.playerId));

    expect(await p.caller.combat.pending()).toBeNull();
    // Cleared, so the prompt cannot come back for the rest of the 10-min TTL.
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, p.playerId))).toHaveLength(0);
  });

  it("confirm refuses (and clears) instead of throwing NOT_HERE past the clear step", async () => {
    const g = await world();
    const p = await enroll(g, { sector: 5 });
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: g,
        sectorNumber: 5,
        npcType: "TRADER",
        name: "Drifting Hauler",
        tier: 1,
        alive: true,
        stats: { fighters: 1, shields: 1, torps: 0 },
      })
      .returning();
    await db.insert(pendingCombat).values({
      playerId: p.playerId,
      npcId: npc!.id,
      seed: 4242,
      expiresAt: new Date(Date.now() + 600_000),
    });
    await db.update(players).set({ sectorNumber: 9 }).where(eq(players.id, p.playerId));

    await expect(p.caller.combat.confirm()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, p.playerId))).toHaveLength(0);
    // The NPC was not fought from four sectors away.
    const [after] = await db.select().from(npcs).where(eq(npcs.id, npc!.id));
    expect(after!.alive).toBe(true);
  });
});

// ── 4. Defending earns the window ───────────────────────────────────────────

describe("immunity covers the side that did not start the fight", () => {
  it("a defender who WINS ends the fight under the post-combat window", async () => {
    const g = await world();
    const attacker = await enroll(g, { sector: 0 });
    const defender = await enroll(g, { sector: 0 });
    await armShip(attacker.playerId, { fighters: 1, shields: 1, torps: 0, hull: 500 });
    await armShip(defender.playerId, { fighters: 800, shields: 900, torps: 60, hull: 500 });

    const now = new Date();
    let outcome: Awaited<ReturnType<typeof initiateCombat>> | null = null;
    for (let s = 1; s <= 60 && !outcome; s++) {
      const candidate = await initiateCombat(db, {
        playerId: attacker.playerId,
        target: { kind: "player", playerId: defender.playerId },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed: s,
        now,
      });
      if (candidate.result.winner === "defender") outcome = candidate;
      else break;
    }
    expect(outcome, "expected the outgunned attacker to lose").toBeTruthy();

    const defenderRow = await playerRow(defender.playerId);
    // Used to be null: successfully defending earned nothing while the losing
    // aggressor walked away with a shield, so a group could feed one strong
    // defender an endless stream of protected attackers.
    expect(defenderRow.pvpImmuneUntil?.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
    // The losing aggressor still gets theirs — the rule adds cover, it does
    // not move it.
    const attackerRow = await playerRow(attacker.playerId);
    expect(attackerRow.pvpImmuneUntil?.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);

    // And it is a real shield: a follow-up wave bounces.
    const third = await enroll(g, { sector: 0 });
    await armShip(third.playerId, { fighters: 500, shields: 500, torps: 20 });
    await expect(third.caller.combat.initiate({ targetPlayerId: defender.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("immunity"),
    });
  });
});

// ── 5. The attacker is not shown the victim's status line ───────────────────

describe("a target's private state stays private", () => {
  it("attacking a pod-pending captain does not leak POD_CHOICE_PENDING to the attacker", async () => {
    const g = await world();
    const attacker = await enroll(g, { sector: 0 });
    const victim = await enroll(g, { sector: 0 });
    await ownedPlanet(g, victim.playerId, { isStarbase: true, sectorNumber: 9 });
    await db
      .insert(ships)
      .values({ playerId: victim.playerId, classKey: "nebula_merchant", name: "Reserve", active: false, holds: 20, shields: 10, fighters: 10, torps: 0, hull: 50 });
    await killIntoPod(victim.playerId); // shipless, pod outstanding

    await expect(attacker.caller.combat.initiate({ targetPlayerId: victim.playerId })).rejects.toMatchObject({
      message: expect.not.stringContaining("POD_CHOICE_PENDING"),
    });
    // And the attacker's OWN pod message still reaches them.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, victim.playerId));
    await ownedPlanet(g, attacker.playerId, { isStarbase: true, sectorNumber: 9 });
    await db
      .insert(ships)
      .values({ playerId: attacker.playerId, classKey: "nebula_merchant", name: "Spare", active: false, holds: 20, shields: 10, fighters: 10, torps: 0, hull: 50 });
    await killIntoPod(attacker.playerId);
    await expect(attacker.caller.combat.initiate({ targetPlayerId: victim.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("POD_CHOICE_PENDING"),
    });
  });
});
