/**
 * Wave 4 — nav/intel field rot (gap inventory items #31, #37, #38, #40).
 *
 * #31 explored-sectors browser — sector_visits was only ever exposed 8 rows at a time
 * #37 intel reveals NAMED points of interest, not "<region> space"
 * #38 StarNav ghost-contact ring + world-grid map coordinates
 * #40 ordnance decay preview that agrees with the daily job
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  landmarks,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  wormholes,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_ORDNANCE_CATALOG, decayOrdnanceStep, initialPortStock } from "@bbs/domain";
import { runOrdnanceDecay } from "@bbs/jobs";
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

/**
 * A 12-sector line laid out west→east on the grid, so bearings are trivially
 * predictable: sector n sits at (n, 0). Links run both ways between
 * neighbours, which makes hop count equal |Δn|.
 *
 *   0 ── 1 ── 2 ── 3 ── 4 ── 5 ── 6 ── 7 ── 8 ── 9 ── 10 ── 11
 *
 * Sector 0 hosts the intel port (pirate = tavern service). Contents are
 * scattered so the browser's filters have something to bite on.
 */
async function navWorld() {
  const id = `w4n-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 12, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    Array.from({ length: 12 }, (_, n) => ({
      galaxyId: id,
      number: n,
      gridX: n,
      gridY: 0,
      region: (n <= 2 ? "fed_space" : "middle") as "fed_space" | "middle",
    }))
  );
  const links: Array<{ galaxyId: string; fromSector: number; toSector: number }> = [];
  for (let n = 0; n < 11; n++) {
    links.push({ galaxyId: id, fromSector: n, toSector: n + 1 });
    links.push({ galaxyId: id, fromSector: n + 1, toSector: n });
  }
  await db.insert(sectorLinks).values(links);

  const mkPort = async (archetypeKey: string, sector: number, name: string) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: sector, name, archetype: archetypeKey }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  // Sector 0: the intel desk (pirate base runs the `tavern` service).
  await mkPort("pirate", 0, "The Rusty Airlock");
  // Sector 2: a named tech port intel should hand over by NAME.
  await mkPort("tech", 2, "Kessler Fabrication");
  await db.insert(planets).values({ galaxyId: id, sectorNumber: 3, name: "Ganymede Reach", planetType: "terran" });
  await db
    .insert(landmarks)
    .values({ galaxyId: id, sectorNumber: 4, landmarkType: "crystal_garden", name: "The Crystal Garden", unique: true, lootBudget: 8_000 });
  await db.insert(wormholes).values({ galaxyId: id, name: "The Long Fall", fromSector: 5, toSector: 11, bidirectional: true });
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `w4n-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `W4n ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 500_000, turns: 250 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Chart a sector without flying: the browser reads sector_visits, not history. */
async function chart(playerId: string, numbers: number[], opts: { visitCount?: number } = {}) {
  await db
    .insert(sectorVisits)
    .values(numbers.map((n) => ({ playerId, sectorNumber: n, visitCount: opts.visitCount ?? 1 })))
    .onConflictDoNothing();
}

async function setStarNav(playerId: string, level: number) {
  await db
    .update(ships)
    .set({ upgrades: { starNav: { installed: true, level } } })
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "w4n-tests");
  await seedShipCatalog(db, "w4n-tests");
  await seedProgressionConfig(db, "w4n-tests");
});

describe("#31 explored-sectors browser", () => {
  it("pages the WHOLE chart and reports what each sector holds", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await chart(a.playerId, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    const page1 = await a.caller.navExtras.exploredSectors({ limit: 5, offset: 0, sort: "number" });
    // Spawn (sector 0) is already a visit record, so the chart is all 12.
    expect(page1.chartedTotal).toBe(12);
    expect(page1.total).toBe(12);
    expect(page1.sectors).toHaveLength(5);
    expect(page1.hasMore).toBe(true);
    expect(page1.sectors.map((s) => s.number)).toEqual([0, 1, 2, 3, 4]);

    // Contents ride the row — the whole point of the browser.
    const tech = page1.sectors.find((s) => s.number === 2)!;
    expect(tech.ports).toEqual([{ name: "Kessler Fabrication", archetype: "tech" }]);
    const planet = page1.sectors.find((s) => s.number === 3)!;
    expect(planet.planets).toEqual([{ name: "Ganymede Reach", mine: false }]);
    const landmark = page1.sectors.find((s) => s.number === 4)!;
    expect(landmark.landmarks).toEqual([{ name: "The Crystal Garden", landmarkType: "crystal_garden" }]);

    // The last page closes the list out.
    const last = await a.caller.navExtras.exploredSectors({ limit: 5, offset: 10, sort: "number" });
    expect(last.sectors.map((s) => s.number)).toEqual([10, 11]);
    expect(last.hasMore).toBe(false);

    // Bidirectional wormhole: BOTH mouths count.
    const tail = await a.caller.navExtras.exploredSectors({ limit: 25, offset: 0, sort: "number" });
    expect(tail.sectors.find((s) => s.number === 5)!.wormholes).toBe(1);
    expect(tail.sectors.find((s) => s.number === 11)!.wormholes).toBe(1);
  });

  it("filters by contents, region, star and note — and keeps chartedTotal honest", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await chart(a.playerId, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    await a.caller.navExtras.setNote({ sectorNumber: 3, note: "good organics run", favorite: true });

    const withPorts = await a.caller.navExtras.exploredSectors({ has: "port", sort: "number" });
    expect(withPorts.sectors.map((s) => s.number)).toEqual([0, 2]);
    // A filtered view still says how big the whole chart is.
    expect(withPorts.total).toBe(2);
    expect(withPorts.chartedTotal).toBe(12);

    const withPlanets = await a.caller.navExtras.exploredSectors({ has: "planet" });
    expect(withPlanets.sectors.map((s) => s.number)).toEqual([3]);
    const withLandmarks = await a.caller.navExtras.exploredSectors({ has: "landmark" });
    expect(withLandmarks.sectors.map((s) => s.number)).toEqual([4]);
    const withWormholes = await a.caller.navExtras.exploredSectors({ has: "wormhole", sort: "number" });
    expect(withWormholes.sectors.map((s) => s.number)).toEqual([5, 11]);
    const noted = await a.caller.navExtras.exploredSectors({ has: "note" });
    expect(noted.sectors.map((s) => s.number)).toEqual([3]);

    const starred = await a.caller.navExtras.exploredSectors({ favorite: true });
    expect(starred.sectors.map((s) => s.number)).toEqual([3]);
    expect(starred.sectors[0]!.note).toBe("good organics run");
    expect(starred.sectors[0]!.favorite).toBe(true);

    const fed = await a.caller.navExtras.exploredSectors({ region: "fed_space", sort: "number" });
    expect(fed.sectors.map((s) => s.number)).toEqual([0, 1, 2]);
    // The region filter's option list comes back with the page.
    expect(fed.regions.sort()).toEqual(["fed_space", "middle"]);
  });

  it("tags favorites (#416): one free-text tag each, case-insensitive filter, counted option list, dropped on un-star", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await chart(a.playerId, [1, 2, 3, 4, 5]);
    await a.caller.navExtras.setNote({ sectorNumber: 2, favorite: true, tag: "  Fuel   stop " });
    await a.caller.navExtras.setNote({ sectorNumber: 3, favorite: true, tag: "hideout" });
    await a.caller.navExtras.setNote({ sectorNumber: 4, favorite: true, tag: "Hideout" });
    await a.caller.navExtras.setNote({ sectorNumber: 5, favorite: true });

    const notes = (await a.caller.navExtras.notes()).notes;
    expect(notes.find((n) => n.sectorNumber === 2)!.tag).toBe("Fuel stop"); // whitespace normalised
    expect(notes.find((n) => n.sectorNumber === 5)!.tag).toBeNull();

    const hide = await a.caller.navExtras.exploredSectors({ tag: "HIDEOUT", sort: "number" });
    expect(hide.sectors.map((s) => s.number)).toEqual([3, 4]);
    expect(hide.sectors[0]!.favoriteTag).toBe("hideout");
    expect(hide.chartedTotal).toBe(6);
    expect(hide.tags).toEqual(expect.arrayContaining([{ tag: "Fuel stop", count: 1 }]));

    // Over-long tags are capped at FAVORITE_TAG_MAX_LENGTH; clearing with "" works.
    await a.caller.navExtras.setNote({ sectorNumber: 5, tag: "x".repeat(40) });
    expect((await a.caller.navExtras.notes()).notes.find((n) => n.sectorNumber === 5)!.tag).toHaveLength(24);
    await a.caller.navExtras.setNote({ sectorNumber: 5, tag: "" });
    expect((await a.caller.navExtras.notes()).notes.find((n) => n.sectorNumber === 5)!.tag).toBeNull();

    // Un-starring drops the tag with the star.
    await a.caller.navExtras.setNote({ sectorNumber: 2, favorite: false });
    const after = await a.caller.navExtras.exploredSectors({ sort: "number" });
    expect(after.sectors.find((s) => s.number === 2)!.favoriteTag).toBeNull();
    expect(after.tags.find((t) => t.tag === "Fuel stop")).toBeUndefined();
  });

  it("searches by sector number and by the captain's own note text", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await chart(a.playerId, [1, 2, 3, 4, 5]);
    await a.caller.navExtras.setNote({ sectorNumber: 4, note: "Crystal stash — come back rich" });

    const byNumber = await a.caller.navExtras.exploredSectors({ search: "4" });
    expect(byNumber.sectors.map((s) => s.number)).toEqual([4]);

    const byNote = await a.caller.navExtras.exploredSectors({ search: "stash" });
    expect(byNote.sectors.map((s) => s.number)).toEqual([4]);

    // A wildcard-stuffed search matches literally — it must not widen the net.
    const wildcard = await a.caller.navExtras.exploredSectors({ search: "%" });
    expect(wildcard.total).toBe(0);
  });

  it("sorts by recency, number and visit count", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await chart(a.playerId, [1, 2, 3]);
    // Hand-set the ordering signals rather than flying, so the assertion is exact.
    const base = Date.UTC(2026, 0, 1);
    for (const [n, minutes, visits] of [
      [1, 30, 9],
      [2, 10, 2],
      [3, 20, 5],
    ] as const) {
      await db
        .update(sectorVisits)
        .set({ lastVisitedAt: new Date(base + minutes * 60_000), firstVisitedAt: new Date(base + minutes * 60_000), visitCount: visits })
        .where(and(eq(sectorVisits.playerId, a.playerId), eq(sectorVisits.sectorNumber, n)));
    }
    await db
      .delete(sectorVisits)
      .where(and(eq(sectorVisits.playerId, a.playerId), eq(sectorVisits.sectorNumber, 0)));

    const recent = await a.caller.navExtras.exploredSectors({ sort: "recent" });
    expect(recent.sectors.map((s) => s.number)).toEqual([1, 3, 2]);
    const oldest = await a.caller.navExtras.exploredSectors({ sort: "oldest" });
    expect(oldest.sectors.map((s) => s.number)).toEqual([2, 3, 1]);
    const visits = await a.caller.navExtras.exploredSectors({ sort: "visits" });
    expect(visits.sectors.map((s) => s.number)).toEqual([1, 3, 2]);
    expect(visits.sectors[0]!.visitCount).toBe(9);
    const numbered = await a.caller.navExtras.exploredSectors({ sort: "number" });
    expect(numbered.sectors.map((s) => s.number)).toEqual([1, 2, 3]);
  });

  it("shows only the caller's own chart", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    await chart(a.playerId, [1, 2, 3, 4, 5, 6, 7]);

    const mine = await a.caller.navExtras.exploredSectors({});
    const theirs = await b.caller.navExtras.exploredSectors({});
    expect(mine.chartedTotal).toBe(8); // 7 charted + the spawn
    expect(theirs.chartedTotal).toBe(1); // just their spawn
  });
});

describe("#37 intel reveals NAMED points of interest", () => {
  it("hands over real ports, planets, landmarks and wormholes — not '<region> space'", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);

    const intel = await a.caller.portServices.buyIntel();
    // Nearest-first from sector 0: 1..5 (the spawn is already charted).
    expect(intel.revealed.map((r) => r.number).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);

    const tech = intel.revealed.find((r) => r.number === 2)!;
    expect(tech.pois).toEqual([{ type: "tech", name: "Kessler Fabrication" }]);
    expect(tech.hasPort).toBe(true);
    expect(tech.territory).toBeTruthy();

    const planet = intel.revealed.find((r) => r.number === 3)!;
    expect(planet.pois).toEqual([{ type: "planet", name: "Ganymede Reach" }]);

    // Landmark discovery — v1 had it, v2 dropped it entirely.
    const landmark = intel.revealed.find((r) => r.number === 4)!;
    expect(landmark.pois).toEqual([{ type: "crystal_garden", name: "The Crystal Garden" }]);

    // Wormhole discovery, likewise.
    const wormhole = intel.revealed.find((r) => r.number === 5)!;
    expect(wormhole.pois).toEqual([{ type: "wormhole", name: "The Long Fall" }]);

    // A genuinely empty sector reports honestly rather than inventing a POI.
    const empty = intel.revealed.find((r) => r.number === 1)!;
    expect(empty.pois).toEqual([]);
    expect(empty.hasPort).toBe(false);
    expect(empty.hasPlanet).toBe(false);
    expect(empty.sectorName).toBeNull();
  });

  it("omits destroyed ports — intel that sells you a crater is a lie", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await db.update(ports).set({ destroyed: true }).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 2)));

    const intel = await a.caller.portServices.buyIntel();
    expect(intel.revealed.find((r) => r.number === 2)!.pois).toEqual([]);
    expect(intel.revealed.find((r) => r.number === 2)!.hasPort).toBe(false);
  });
});

describe("#38 StarNav ghost contacts + map coordinates", () => {
  it("carries world-grid coordinates on every resolved contact", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await setStarNav(a.playerId, 2);
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, a.playerId));

    const sweep = await a.caller.nav.scanner();
    expect(sweep.range).toBe(2);
    const here = sweep.sectors.find((s) => s.distance === 0)!;
    expect({ x: here.gridX, y: here.gridY }).toEqual({ x: 5, y: 0 });
    // The line world puts sector n at (n, 0) — the map can now draw the real shape.
    for (const s of sweep.sectors) expect({ x: s.gridX, y: s.gridY }).toEqual({ x: s.number, y: 0 });
  });

  it("gates the ghost ring to the top sensor tiers", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, a.playerId));

    // L3 already sweeps the maximum 3 hops — and sees no ring.
    await setStarNav(a.playerId, 3);
    const belowGate = await a.caller.nav.scanner();
    expect(belowGate.range).toBe(3);
    expect(belowGate.ghostContacts).toEqual([]);

    // L4 sweeps exactly as far, and gets the ring as its upgrade.
    await setStarNav(a.playerId, 4);
    const atGate = await a.caller.nav.scanner();
    expect(atGate.range).toBe(3);
    expect(atGate.sectors.map((s) => s.number).sort((x, y) => x - y)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    // One hop past the rim in each direction: 1 (west) and 9 (east).
    expect(atGate.ghostContacts).toEqual([
      { number: 1, bearing: "W" },
      { number: 9, bearing: "E" },
    ]);
  });

  it("hands over a bearing and NOTHING else — ghosts never leak sector detail", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, a.playerId));
    await setStarNav(a.playerId, 5);

    const sweep = await a.caller.nav.scanner();
    const resolved = new Set(sweep.sectors.map((s) => s.number));
    for (const ghost of sweep.ghostContacts) {
      // A ghost is by definition NOT in the resolved set…
      expect(resolved.has(ghost.number)).toBe(false);
      // …and carries only these two keys.
      expect(Object.keys(ghost).sort()).toEqual(["bearing", "number"]);
    }
    // The resolved sectors' connection lists still stop at the sweep edge —
    // the ring must not smuggle the graph out past the range cap.
    for (const s of sweep.sectors) {
      for (const conn of s.connections) expect(resolved.has(conn)).toBe(true);
    }
  });

  it("a blind captain gets neither a sweep nor a ring", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await db.update(ships).set({ upgrades: {} }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const sweep = await a.caller.nav.scanner();
    expect(sweep.range).toBe(0);
    expect(sweep.sectors).toEqual([]);
    expect(sweep.ghostContacts).toEqual([]);
  });
});

describe("#40 ordnance decay preview", () => {
  it("quotes the rate and a projection that the daily job then reproduces exactly", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 6 }).where(eq(players.id, a.playerId));
    await db.insert(deployables).values({
      galaxyId: w.id,
      sectorNumber: 6,
      ownerPlayerId: a.playerId,
      kind: "mines",
      quantity: 100,
    });

    const [row] = await a.caller.ordnance.list();
    expect(row!.kind).toBe("mines");
    expect(row!.name).toBe("Mines");
    expect(row!.decayPerDay).toBe(0.02);
    expect(row!.decayProjection.map((p) => p.day)).toEqual([1, 7, 30]);
    expect(row!.decayProjection[0]!.quantity).toBe(98);
    expect(row!.decayDaysToEmpty).toBeGreaterThan(30);

    // Run the REAL daily job seven times and land on the quoted 7-day figure.
    for (let d = 0; d < 7; d++) {
      await runOrdnanceDecay(db, w.id, DEFAULT_ORDNANCE_CATALOG, { daily: true });
    }
    const [after] = await db.select().from(deployables).where(eq(deployables.galaxyId, w.id));
    expect(after!.quantity).toBe(row!.decayProjection.find((p) => p.day === 7)!.quantity);
    // …and the job used the same step function the preview did.
    let replay = 100;
    for (let d = 0; d < 7; d++) replay = decayOrdnanceStep(replay, 0.02);
    expect(after!.quantity).toBe(replay);
  });

  it("says 'no decay' for cloak fields rather than projecting a phantom curve", async () => {
    const w = await navWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 7 }).where(eq(players.id, a.playerId));
    await db.insert(deployables).values({
      galaxyId: w.id,
      sectorNumber: 7,
      ownerPlayerId: a.playerId,
      kind: "cloak_fields",
      quantity: 1,
      expiresAt: new Date(Date.now() + 48 * 3600_000),
    });

    const [row] = await a.caller.ordnance.list();
    expect(row!.decayPerDay).toBe(0);
    expect(row!.decayProjection).toEqual([]);
    expect(row!.decayDaysToEmpty).toBeNull();
    // Cloak fields run on a clock, and the clock is on the wire.
    expect(row!.expiresAt).toBeTruthy();
  });
});
