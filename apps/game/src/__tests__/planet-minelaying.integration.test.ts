/**
 * Planetary minelaying — planet-sector-defense spec §7 (ACCEPTED 2026-08-04)
 * over real Postgres.
 *
 * The point of §7 over §5 is that it adds NO engine path: garrison fighters
 * become ORDINARY catalog mines, so every existing rule applies untouched.
 * These tests prove exactly that — the rows a planet lays are put through the
 * same entry trigger, the same decay job and the same ordnance.attack as
 * mines bought at a Supply shop — plus the gates and the siege coupling that
 * make the trade a real one.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_ORDNANCE_CATALOG,
  DEFAULT_PLANET_CONFIG,
  DEFAULT_PLANET_DEFENSE_CONFIG,
  DEFAULT_SHIP_CATALOG,
  seededRng,
} from "@bbs/domain";
import { runOrdnanceDecay } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer } from "../repos/nav.js";
import { attackOrdnance } from "../repos/ordnance.js";
import { attackPlanet } from "../repos/planets.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const DEFENSE = DEFAULT_PLANET_DEFENSE_CONFIG;
const MINES = DEFAULT_ORDNANCE_CATALOG.types.find((t) => t.key === "mines")!;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/**
 * Sectors 0(fed_core) — 1 — 2 — 3, all linked in a line. Planets live in
 * sector 2: not sector 0, not the sector-0 ring (that's 1), no protected
 * port — i.e. legal deploy space. Sector 3 is where entrants come from.
 */
async function mineWorld() {
  const id = `mln-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 4,
    seed: "s",
    pvpEnabled: true,
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const, territory: "federation" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 2, gridX: 2, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 3, gridX: 3, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3)]);
  const mk = async (sector: number) => {
    const [p] = await db
      .insert(planets)
      .values({ galaxyId: id, sectorNumber: sector, name: `M${sector}-${randomUUID().slice(0, 4)}`, planetType: "terran" })
      .returning();
    return p!;
  };
  return { id, planet: await mk(2), second: await mk(2), ringPlanet: await mk(1) };
}

async function enroll(galaxyId: string, opts: { credits?: number; sector?: number; xp?: number } = {}) {
  const uid = `mln-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Mln ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: opts.xp ?? 250_000, level: 50, credits: opts.credits ?? 1_000_000, sectorNumber: opts.sector ?? 2 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Claim, arm the barracks, stock the garrison, and drop the fresh-claim truce. */
async function claimAndGarrison(
  owner: Awaited<ReturnType<typeof enroll>>,
  planetId: string,
  opts: { garrison?: number; barracks?: number } = {}
) {
  await owner.caller.planets.claim({ planetId });
  await db
    .update(planets)
    .set({
      truceUntil: null,
      garrison: opts.garrison ?? 600,
      structures: { warehouse: 0, habitat: 0, factory: 0, shield: 0, barracks: opts.barracks ?? 1, citadel: 0 },
    })
    .where(eq(planets.id, planetId));
}

async function minesIn(galaxyId: string, sectorNumber: number) {
  const rows = await db
    .select()
    .from(deployables)
    .where(
      and(eq(deployables.galaxyId, galaxyId), eq(deployables.sectorNumber, sectorNumber), eq(deployables.kind, "mines"))
    );
  return rows;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "mln-tests");
  await seedShipCatalog(db, "mln-tests");
  await seedPlanetConfig(db, "mln-tests");
  await seedOrdnanceCatalog(db, "mln-tests");
  await seedItemsCatalog(db, "mln-tests");
});

describe("planets.layMines — the conversion (§7.1)", () => {
  it("debits the garrison and the wallet and writes a real catalog mine row", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id, { garrison: 600 });

    const [before] = await db.select().from(players).where(eq(players.id, owner.playerId));
    const result = await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 3 });

    // Spec §7.3: 6 fighters + 150cr each, exactly.
    expect(result.mines).toBe(3);
    expect(result.fightersSpent).toBe(3 * DEFENSE.fightersPerMine); // 18
    expect(result.creditsSpent).toBe(3 * DEFENSE.mineLayCreditCost); // 450
    expect(result.garrison).toBe(600 - 18);
    expect(result.sectorMines).toBe(3);

    // Garrison conservation (§7.6.1) is a real DB write, not a report.
    const [planet] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(planet!.garrison).toBe(582);

    // Credits burn from the wallet; one turn is spent (TURN_COSTS.planetLayMines).
    const [after] = await db.select().from(players).where(eq(players.id, owner.playerId));
    expect(after!.credits).toBe(before!.credits - 450);
    expect(after!.turns).toBe(before!.turns - 1);

    // §7.6.2: an ORDINARY mines row owned by the planet owner. No new kind.
    const rows = await minesIn(w.id, 2);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "mines", quantity: 3, ownerPlayerId: owner.playerId, sectorNumber: 2 });
    expect(rows[0]!.expiresAt).toBeNull();

    // A second lay stacks onto the same row rather than fragmenting.
    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 2 });
    const stacked = await minesIn(w.id, 2);
    expect(stacked).toHaveLength(1);
    expect(stacked[0]!.quantity).toBe(5);
    const [planet2] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    expect(planet2!.garrison).toBe(600 - 30);

    // Private audit trail naming the actor (§7.6.8).
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.playerId, owner.playerId));
    const laid = events.filter((e) => e.eventType === "PlanetMinesLaid");
    expect(laid).toHaveLength(2);
    expect(laid[0]!.payload).toMatchObject({ planetId: w.planet.id, actorPlayerId: owner.playerId, mines: 3 });
  });

  it("falls back to the bank when the wallet is short (wallet-then-bank)", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id);
    // 100 in the wallet, the rest banked: 4 mines cost 600.
    await db.update(players).set({ credits: 100, bankCredits: 10_000 }).where(eq(players.id, owner.playerId));

    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 4 });
    const [after] = await db.select().from(players).where(eq(players.id, owner.playerId));
    expect(after!.credits).toBe(0);
    expect(after!.bankCredits).toBe(10_000 - 500);
  });
});

describe("planet-laid mines ARE bought mines (§7.6.2) — no second engine path", () => {
  it("arm on entry through applyEntryTriggers, exempt the owner, and are consumed", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id, { garrison: 600 });
    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 20 });

    // The owner walks back into their own sector: friendly fire never fires.
    await db.update(players).set({ sectorNumber: 3 }).where(eq(players.id, owner.playerId));
    const ownerMove = await movePlayer(db, {
      playerId: owner.playerId,
      fromSector: 3,
      toSector: 2,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(7) },
    });
    expect(ownerMove.encounter).toBeNull();

    // A corp-mate is exempt too (#1080) — the shipped rule, unchanged.
    const { corp } = await owner.caller.corps.create({ name: `Mine ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id, { sector: 3 });
    await mate.caller.corps.join({ corpId: corp.id });
    const mateMove = await movePlayer(db, {
      playerId: mate.playerId,
      fromSector: 3,
      toSector: 2,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(7) },
    });
    expect(mateMove.encounter).toBeNull();

    // A stranger eats the standard mine roll — same trigger, same cap, same damage.
    const hostile = await enroll(w.id, { sector: 3 });
    await db.update(ships).set({ shields: 2_000 }).where(and(eq(ships.playerId, hostile.playerId), eq(ships.active, true)));
    const hit = await movePlayer(db, {
      playerId: hostile.playerId,
      fromSector: 3,
      toSector: 2,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(7) },
    });
    expect(hit.encounter).not.toBeNull();
    expect(hit.encounter!.minesTriggered).toBeGreaterThan(0);
    expect(hit.encounter!.minesTriggered).toBeLessThanOrEqual(DEFAULT_ORDNANCE_CATALOG.mineTriggerCap);
    expect(hit.encounter!.mineDamage).toBeGreaterThan(0);

    // Triggered mines are spent from the planet's row (no recall, no refund).
    const rows = await minesIn(w.id, 2);
    expect(rows[0]!.quantity).toBe(20 - hit.encounter!.minesTriggered);
  });

  it("skips PvP-immune entrants exactly as bought mines do", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id);
    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 20 });

    const immune = await enroll(w.id, { sector: 3 });
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 120_000) })
      .where(eq(players.id, immune.playerId));
    const pass = await movePlayer(db, {
      playerId: immune.playerId,
      fromSector: 3,
      toSector: 2,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(7) },
    });
    expect(pass.encounter).toBeNull();
    expect((await minesIn(w.id, 2))[0]!.quantity).toBe(20);
  });

  it("decays on the daily job at the catalog rate", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id);
    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 20 });

    await runOrdnanceDecay(db, w.id, DEFAULT_ORDNANCE_CATALOG, { daily: true });
    expect((await minesIn(w.id, 2))[0]!.quantity).toBe(Math.floor(20 * (1 - MINES.decayPerDay))); // 19
  });

  it("is destructible through the deliberate ordnance.attack", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id);
    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 10 });

    const attacker = await enroll(w.id, { sector: 2 });
    await db
      .update(ships)
      .set({ fighters: 500, torps: 100, shields: 500 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));
    const result = await attackOrdnance(db, {
      playerId: attacker.playerId,
      catalog: DEFAULT_ORDNANCE_CATALOG,
      rng: () => 0, // deterministic win
    });
    expect(result.won).toBe(true);
    expect(result.destroyedUnits).toBe(10);
    expect(await minesIn(w.id, 2)).toHaveLength(0);
  });
});

describe("planets.layMines gates — each rejects with its own reason", () => {
  it("needs a barracks", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id, { barracks: 0 });
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("barracks"),
    });
  });

  it("needs the garrison to cover the conversion", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    // 17 fighters funds 2 mines (12) but never 3 (18).
    await claimAndGarrison(owner, w.planet.id, { garrison: 17 });
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 3 })).rejects.toMatchObject({
      message: expect.stringContaining("garrison fighters"),
    });
    const ok = await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 2 });
    expect(ok.garrison).toBe(5);
  });

  it("needs the credits", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id);
    await db.update(players).set({ credits: 100, bankCredits: 0 }).where(eq(players.id, owner.playerId));
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("credits"),
    });
  });

  it("refuses a stranger and honours the C3 planet.build policy for corp-mates (§7.4)", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id);

    const stranger = await enroll(w.id, { sector: 2 });
    await expect(stranger.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("Not your planet"),
    });

    // A rank-and-file corp-mate is blocked while planet.build is false (its default).
    const { corp } = await owner.caller.corps.create({ name: `Pol ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id, { sector: 2 });
    await mate.caller.corps.join({ corpId: corp.id });
    await expect(mate.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("does not allow member construction"),
    });

    // Flip the EXISTING key — no new policy was invented for this leg.
    await owner.caller.corps.settings({ policies: { planet: { build: true } } });
    const laid = await mate.caller.planets.layMines({ planetId: w.planet.id, mines: 1 });
    expect(laid.mines).toBe(1);

    // The row belongs to the OWNER even though a corp-mate laid it, and the
    // outbox names the actor (§7.6.8).
    const rows = await minesIn(w.id, 2);
    expect(rows[0]!.ownerPlayerId).toBe(owner.playerId);
    const [event] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, mate.playerId), eq(outboxEvents.eventType, "PlanetMinesLaid")));
    expect(event!.payload).toMatchObject({ actorPlayerId: mate.playerId, ownerPlayerId: owner.playerId });
  });

  it("counts against the shared sector cap — planet mines are not their own pool (§7.6.3)", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 4_000_000 });
    await claimAndGarrison(owner, w.planet.id, { garrison: 5_000 });

    // A non-owner's ship-laid mines share the same sector pool: they fill the
    // plain sectorCap (100) and stop there — the owned-planet bonus is not theirs.
    const other = await enroll(w.id, { sector: 2, credits: 4_000_000 });
    await db.update(players).set({ inventory: { proximity_mine: 200 } }).where(eq(players.id, other.playerId));
    await other.caller.ordnance.deploy({ kind: "mines", quantity: MINES.sectorCap });
    await expect(other.caller.ordnance.deploy({ kind: "mines", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining(`Sector cap for Mines is ${MINES.sectorCap}`),
    });

    // The planet OWNER lays on top of that pool up to sectorCap + the
    // owned-planet bonus (ruling 2026-09-22) — the rows are theirs.
    const bonus = MINES.ownedPlanetSectorBonus ?? 0;
    expect(bonus).toBeGreaterThan(0);
    for (let laid = 0; laid < bonus; laid += DEFENSE.maxMinesPerLay) {
      await owner.caller.planets.layMines({ planetId: w.planet.id, mines: Math.min(DEFENSE.maxMinesPerLay, bonus - laid) });
    }
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      message: expect.stringContaining(`Sector cap for Mines is ${MINES.sectorCap + bonus}`),
    });
  });

  it("obeys no-deploy zones with the same message assertDeployable raises (§7.6.4)", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000, sector: 1 });
    await claimAndGarrison(owner, w.ringPlanet.id);
    await expect(owner.caller.planets.layMines({ planetId: w.ringPlanet.id, mines: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("sector-0 ring is protected"),
    });
  });

  it("requires co-location and the level gate, and caps the per-call quantity", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });
    await claimAndGarrison(owner, w.planet.id, { garrison: 5_000 });

    await expect(
      owner.caller.planets.layMines({ planetId: w.planet.id, mines: DEFENSE.maxMinesPerLay + 1 })
    ).rejects.toMatchObject({ message: expect.stringContaining(`At most ${DEFENSE.maxMinesPerLay} mines per lay`) });

    await db.update(players).set({ sectorNumber: 3 }).where(eq(players.id, owner.playerId));
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("must be at the planet"),
    });

    // Level gate: planet_config.defense.layLevelGate (8), defaulted in for
    // galaxies whose stored level_gates row predates the leg.
    await db.update(players).set({ sectorNumber: 2, xp: 0 }).where(eq(players.id, owner.playerId));
    await expect(owner.caller.planets.layMines({ planetId: w.planet.id, mines: 1 })).rejects.toMatchObject({
      message: expect.stringContaining(`Requires level ${DEFENSE.layLevelGate}`),
    });
  });
});

describe("§7.6.6 siege coupling — mining the approaches weakens the planet", () => {
  it("laying mines measurably raises an attacker's odds against the same planet", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 4_000_000 });
    const owner2 = await enroll(w.id, { credits: 4_000_000 });
    await claimAndGarrison(owner, w.planet.id, { garrison: 600, barracks: 3 });
    await claimAndGarrison(owner2, w.second.id, { garrison: 600, barracks: 3 });

    // Only the SECOND planet spends its garrison on the approaches.
    const laid = await owner2.caller.planets.layMines({ planetId: w.second.id, mines: 20 });
    expect(laid.fightersSpent).toBe(120);
    expect(laid.garrison).toBe(480);

    const attacker = await enroll(w.id, { sector: 2 });
    await db
      .update(ships)
      .set({ fighters: 400, shields: 300, torps: 20 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    const raid = (planetId: string) =>
      attackPlanet(db, {
        playerId: attacker.playerId,
        planetId,
        config: DEFAULT_PLANET_CONFIG,
        volumes: { fuel: 1, organics: 1, equipment: 2 },
        shipCatalog: DEFAULT_SHIP_CATALOG,
        rng: () => 0.5, // no jitter: the probability IS the formula
      });

    const vsFull = await raid(w.planet.id);
    const vsMined = await raid(w.second.id);
    expect(vsMined.winProbability).toBeGreaterThan(vsFull.winProbability);
    expect(vsMined.garrisonBefore).toBe(480);
    expect(vsFull.garrisonBefore).toBe(600);
  });
});

describe("planets.info exposes honest minelay rules (§7.7 step 4)", () => {
  it("wires costs, caps, the live sector count and the ONE blocking reason", async () => {
    const w = await mineWorld();
    const owner = await enroll(w.id, { credits: 400_000 });

    // No barracks yet → the card is disabled and says why.
    await claimAndGarrison(owner, w.planet.id, { garrison: 600, barracks: 0 });
    const noBarracks = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(noBarracks.mineLayRules).toMatchObject({
      enabled: true,
      fightersPerMine: DEFENSE.fightersPerMine,
      creditCost: DEFENSE.mineLayCreditCost,
      maxPerLay: DEFENSE.maxMinesPerLay,
      // Claimed planet → its owner's ceiling carries the owned-planet bonus.
      sectorCap: MINES.sectorCap + (MINES.ownedPlanetSectorBonus ?? 0),
      ownerCap: MINES.playerCap,
      sectorMines: 0,
      canLay: false,
      maxLayable: 0,
    });
    expect(noBarracks.mineLayRules.blockedReason).toContain("barracks");

    // Barracks up → layable, and maxLayable is the tightest real limit.
    await db
      .update(planets)
      .set({ structures: { warehouse: 0, habitat: 0, factory: 0, shield: 0, barracks: 1, citadel: 0 } })
      .where(eq(planets.id, w.planet.id));
    const ready = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(ready.mineLayRules).toMatchObject({ canLay: true, blockedReason: null, maxLayable: DEFENSE.maxMinesPerLay });

    await owner.caller.planets.layMines({ planetId: w.planet.id, mines: 5 });
    const after = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(after.mineLayRules).toMatchObject({ sectorMines: 5, ownerMines: 5, canLay: true });

    // A thin garrison caps the picker without blocking outright.
    await db.update(planets).set({ garrison: 13 }).where(eq(planets.id, w.planet.id));
    const thin = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(thin.mineLayRules.maxLayable).toBe(2); // floor(13 / 6)

    // A stranger sees the truth about their own rights.
    const stranger = await enroll(w.id, { sector: 2 });
    const seen = await stranger.caller.planets.info({ planetId: w.planet.id });
    expect(seen.mineLayRules).toMatchObject({ canLay: false, maxLayable: 0 });
    expect(seen.mineLayRules.blockedReason).toContain("Not your planet");
  });
});
