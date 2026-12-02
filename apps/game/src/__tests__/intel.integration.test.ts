/**
 * Sector intel over real Postgres — #414 sensor-buoy tattles, #374 port
 * informants, #373 wanted-board last-seen.
 *
 * World: 0 (fed_core) - 1 - 2 (stardock) - 3, plus 1 - 4 - 5 (middle).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  bounties,
  createDb,
  creditLedgerDaily,
  deployables,
  galaxies,
  outboxEvents,
  planets,
  playerSightings,
  players,
  ports,
  seasons,
  sectorLinks,
  sectorVisits,
  sectorWatchAlerts,
  sectors,
  seedLimpetConfig,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_INTEL_CONFIG, informantCost } from "@bbs/domain";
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

async function world() {
  const id = `intel-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  const region = (n: number) => (n === 0 ? ("fed_core" as const) : n === 3 ? ("fed_space" as const) : ("middle" as const));
  await db.insert(sectors).values([0, 1, 2, 3, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: region(n) })));
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3), ...both(1, 4), ...both(4, 5)]);
  await db.insert(ports).values({ galaxyId: id, sectorNumber: 2, name: "Dock", archetype: "stardock" });
  return id;
}

async function enroll(galaxyId: string, sector: number, credits = 200_000) {
  const uid = `intel-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Int ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits, sectorNumber: sector }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, handle: player.handle };
}

async function eventsFor(playerId: string, type: string) {
  return db
    .select()
    .from(outboxEvents)
    .where(and(eq(outboxEvents.playerId, playerId), eq(outboxEvents.eventType, type)));
}

async function plantBuoy(galaxyId: string, ownerPlayerId: string, sectorNumber: number) {
  await db.insert(deployables).values({ galaxyId, ownerPlayerId, sectorNumber, kind: "sensor_buoys", quantity: 2 });
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "intel-tests");
  await seedShipCatalog(db, "intel-tests");
  await seedOrdnanceCatalog(db, "intel-tests");
  await seedLimpetConfig(db, "intel-tests");
});

describe("sensor buoys tattle (#414)", () => {
  it("alerts the owner when a ship enters, once per cooldown, silent for the entrant", async () => {
    const g = await world();
    const owner = await enroll(g, 0);
    const mark = await enroll(g, 1);
    await plantBuoy(g, owner.playerId, 4);

    await mark.caller.nav.move({ fromSector: 1, toSector: 4 });
    const first = await eventsFor(owner.playerId, "BuoyContact");
    expect(first).toHaveLength(1);
    expect(first[0]!.payload).toMatchObject({ sectorNumber: 4, entrantPlayerId: mark.playerId, entrantHandle: mark.handle, cloaked: false });
    expect(first[0]!.payload).not.toHaveProperty("planetId");
    expect(await eventsFor(mark.playerId, "BuoyContact")).toHaveLength(0);

    // Pacing in and out inside the cooldown buzzes once.
    await mark.caller.nav.move({ fromSector: 4, toSector: 1 });
    await mark.caller.nav.move({ fromSector: 1, toSector: 4 });
    expect(await eventsFor(owner.playerId, "BuoyContact")).toHaveLength(1);

    // The owner's own arrivals never tattle.
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));
    await owner.caller.nav.move({ fromSector: 5, toSector: 4 });
    expect((await eventsFor(owner.playerId, "BuoyContact")).filter((e) => (e.payload as { entrantPlayerId: string }).entrantPlayerId === owner.playerId)).toHaveLength(0);
  });

  it("misses a cloaked ship unless the owner's StarNav sees through cloaks", async () => {
    const g = await world();
    const blind = await enroll(g, 0);
    const sharp = await enroll(g, 0);
    const ghost = await enroll(g, 1);
    await plantBuoy(g, blind.playerId, 4);
    await plantBuoy(g, sharp.playerId, 4);
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, sharp.playerId), eq(ships.active, true)));
    await db
      .update(ships)
      .set({ upgrades: { ...((ship!.upgrades as Record<string, unknown>) ?? {}), starNav: { installed: true, level: 4 } } })
      .where(eq(ships.id, ship!.id));
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, ghost.playerId));

    await ghost.caller.nav.move({ fromSector: 1, toSector: 4 });
    expect(await eventsFor(blind.playerId, "BuoyContact")).toHaveLength(0);
    const seen = await eventsFor(sharp.playerId, "BuoyContact");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.payload).toMatchObject({ cloaked: true });
  });

  it("ignores the owner's corp-mates", async () => {
    const g = await world();
    const owner = await enroll(g, 0);
    const mate = await enroll(g, 1);
    const corpId = randomUUID();
    await db.update(players).set({ corpId }).where(inArray(players.id, [owner.playerId, mate.playerId]));
    await plantBuoy(g, owner.playerId, 4);
    await mate.caller.nav.move({ fromSector: 1, toSector: 4 });
    expect(await eventsFor(owner.playerId, "BuoyContact")).toHaveLength(0);
  });
});

describe("port informants (#374)", () => {
  it("hires at a port (credits sink), tips on the named mark only, and lapses", async () => {
    const g = await world();
    const client = await enroll(g, 2, 50_000);
    const mark = await enroll(g, 1);
    const bystander = await enroll(g, 1);

    const hours = 2;
    const cost = informantCost(DEFAULT_INTEL_CONFIG.informant, hours, true);
    const hired = await client.caller.intel.hireInformant({ hours, targetPlayerId: mark.playerId });
    expect(hired.player.credits).toBe(50_000 - cost);
    expect(hired.informant).toMatchObject({ sectorNumber: 2, portName: "Dock", targetHandle: mark.handle, cost });
    const ledger = await db
      .select()
      .from(creditLedgerDaily)
      .where(and(eq(creditLedgerDaily.galaxyId, g), eq(creditLedgerDaily.category, "informant_hire")));
    expect(ledger[0]).toMatchObject({ kind: "sink", amount: cost });

    await bystander.caller.nav.move({ fromSector: 1, toSector: 2 });
    expect(await eventsFor(client.playerId, "InformantTip")).toHaveLength(0);
    await mark.caller.nav.move({ fromSector: 1, toSector: 2 });
    const tips = await eventsFor(client.playerId, "InformantTip");
    expect(tips).toHaveLength(1);
    expect(tips[0]!.payload).toMatchObject({ sectorNumber: 2, portName: "Dock", entrantPlayerId: mark.playerId, targeted: true });

    const listed = await client.caller.intel.informants();
    expect(listed.informants).toHaveLength(1);
    expect(listed.pricing.maxActive).toBe(DEFAULT_INTEL_CONFIG.informant.maxActivePerPlayer);

    // Lapsed informants say nothing.
    await db.execute(
      // shift the whole window into the past (CHECK keeps expires > created)
      sql`update informants set created_at = now() - interval '5 hours', expires_at = now() - interval '1 hour' where owner_player_id = ${client.playerId}`
    );
    await mark.caller.nav.move({ fromSector: 2, toSector: 1 });
    await db.delete(sectorWatchAlerts).where(eq(sectorWatchAlerts.ownerPlayerId, client.playerId));
    await mark.caller.nav.move({ fromSector: 1, toSector: 2 });
    expect(await eventsFor(client.playerId, "InformantTip")).toHaveLength(1);
    expect((await client.caller.intel.informants()).informants).toHaveLength(0);
  });

  it("anyone-watch costs the multiplier; rejects no-port sectors, bad hours, the cap and self-targets; dismiss works", async () => {
    const g = await world();
    const client = await enroll(g, 2, 1_000_000);
    const hours = 3;
    const r = await client.caller.intel.hireInformant({ hours });
    expect(r.informant.cost).toBe(informantCost(DEFAULT_INTEL_CONFIG.informant, hours, false));
    expect(r.informant.cost).toBe(DEFAULT_INTEL_CONFIG.informant.costPerHour * hours * DEFAULT_INTEL_CONFIG.informant.anyoneMultiplier);

    await expect(client.caller.intel.hireInformant({ hours: 999 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(client.caller.intel.hireInformant({ hours: 1, targetPlayerId: client.playerId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    for (let i = 1; i < DEFAULT_INTEL_CONFIG.informant.maxActivePerPlayer; i++) await client.caller.intel.hireInformant({ hours: 1 });
    await expect(client.caller.intel.hireInformant({ hours: 1 })).rejects.toMatchObject({ message: expect.stringContaining("at most") });

    await client.caller.intel.dismissInformant({ informantId: r.informant.id });
    expect((await client.caller.intel.informants()).informants).toHaveLength(DEFAULT_INTEL_CONFIG.informant.maxActivePerPlayer - 1);

    await db.update(players).set({ sectorNumber: 4 }).where(eq(players.id, client.playerId));
    await expect(client.caller.intel.hireInformant({ hours: 1 })).rejects.toMatchObject({ message: expect.stringContaining("no port") });
  });
});

describe("wanted board last-seen (#373, #500 one-hour delay)", () => {
  /** Push the mark's open sighting back in time (sightings are written at arrival). */
  const ageOpenSighting = (playerId: string, ms: number) =>
    db.update(playerSightings).set({ openAt: new Date(Date.now() - ms) }).where(eq(playerSightings.playerId, playerId));

  it("withholds the sector for an hour, then shows an age-bucketed trail; hides cloaked arrivals; never places a landed captain on an unfound planet", async () => {
    const g = await world();
    const hunter = await enroll(g, 0);
    const mark = await enroll(g, 1);
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: mark.playerId, source: "federation", amount: 5_000 });
    const rowFor = async () => (await hunter.caller.bounty.board()).bounties.find((b) => b.targetPlayerId === mark.playerId)!;

    const board0 = await rowFor();
    expect(board0.lastSeen).toBeNull();
    expect(board0.seenRecently).toBe(false);

    // #500: a fresh arrival is "seen recently" with no sector on the wire at all.
    await mark.caller.nav.move({ fromSector: 1, toSector: 4 });
    let row = await rowFor();
    expect(row.lastSeen).toBeNull();
    expect(row.seenRecently).toBe(true);

    // Just under the hour: still no sector. Past the hour: the trail publishes.
    await ageOpenSighting(mark.playerId, 59 * 60_000);
    expect((await rowFor()).lastSeen).toBeNull();
    await ageOpenSighting(mark.playerId, 2 * 3_600_000);
    row = await rowFor();
    expect(row.lastSeen).toEqual({ sectorNumber: 4, age: "under_6h" });
    expect(row.seenRecently).toBe(false);

    // A cloaked hop is invisible to a blind hunter: the trail stays at 4, nothing recent.
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, mark.playerId));
    await mark.caller.nav.move({ fromSector: 4, toSector: 5 });
    row = await rowFor();
    expect(row.lastSeen?.sectorNumber).toBe(4);
    expect(row.seenRecently).toBe(false);

    // Back in the open: the new arrival replaces the open sighting and is recent.
    await db.update(players).set({ cloakedUntil: null }).where(eq(players.id, mark.playerId));
    await mark.caller.nav.move({ fromSector: 5, toSector: 4 });
    row = await rowFor();
    expect(row.lastSeen).toBeNull();
    expect(row.seenRecently).toBe(true);

    // Landed on a planet in the sighted sector: withheld until the hunter has found it.
    await ageOpenSighting(mark.playerId, 2 * 3_600_000);
    const [planet] = await db.insert(planets).values({ galaxyId: g, sectorNumber: 4, name: "Hideaway", planetType: "terran" }).returning();
    await db.update(ships).set({ landedOnPlanet: planet!.id }).where(and(eq(ships.playerId, mark.playerId), eq(ships.active, true)));
    row = await rowFor();
    expect(row.lastSeen).toEqual({ sectorNumber: null, age: "under_6h" });
    await db.insert(sectorVisits).values({ playerId: hunter.playerId, sectorNumber: 4 });
    row = await rowFor();
    expect(row.lastSeen?.sectorNumber).toBe(4);
  });
});
