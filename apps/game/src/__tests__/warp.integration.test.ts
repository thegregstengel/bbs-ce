/**
 * Warp leg integration tests — nav.warp / warpPreview / scanner over the
 * ship module's drive tech. Fixture: a 6-sector chain 0-1-2-3-4-5 with a
 * stardock at 0 (drives + funds) and a port at 3 (first-visit XP check).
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
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_SHIP_CATALOG, initialPortStock } from "@bbs/domain";
import { MASKED_ROUTE_HOP, createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { ROUTE_MAX_HOPS, ROUTE_MAX_NODES } from "../repos/nav.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function warpWorld() {
  const id = `warp-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db
    .insert(sectors)
    .values([0, 1, 2, 3, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  const links = [];
  for (let n = 0; n < 5; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
  await db.insert(sectorLinks).values(links);

  const stardock = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [dock] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Dock", archetype: "stardock" }).returning();
  await db.insert(portStock).values(initialPortStock(stardock, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: dock!.id, ...r })));
  const standard = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [mid] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 3, name: "Waypoint", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(standard, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: mid!.id, ...r })));

  const uid = `warp-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Warp ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  // Funds + XP for hulls and drives: exactly the StarNav L2 gate, so the
  // scanner test can reach L2 and stop short of L3. Ladder-derived — the
  // gates are re-tuned per season (100-ladder, 2026-08-15).
  await db
    .update(players)
    .set({ credits: 2_000_000, xp: DEFAULT_SHIP_CATALOG.drives.starnav.xpGates[1]! })
    .where(eq(players.id, player.id));
  return { id, caller, playerId: player.id };
}

/** Walk 0→…→to and back, marking sectors visited the legitimate way. */
async function walkTo(caller: ReturnType<typeof callerFor>, to: number) {
  // Hop context on failure — the #43 parallel flake surfaces here as STALE_LOCATION.
  const hop = async (from: number, toSector: number) => {
    try {
      await caller.nav.move({ fromSector: from, toSector });
    } catch (err) {
      throw new Error(`walkTo hop ${from}→${toSector} failed: ${(err as Error).message}`);
    }
  };
  for (let n = 0; n < to; n++) await hop(n, n + 1);
  for (let n = to; n > 0; n--) await hop(n, n - 1);
}

async function withWarpDrive(w: Awaited<ReturnType<typeof warpWorld>>, levels = 1) {
  await w.caller.ship.buy({ classKey: "corestar_freighter" }); // tier 2 — warp-capable
  for (let i = 0; i < levels; i++) await w.caller.ship.installDrive({ drive: "warp" });
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "warp-tests");
  await seedShipCatalog(db, "warp-tests");
  await seedPlanetConfig(db, "warp-tests");
});

describe("nav.warpPreview", () => {
  it("quotes route/distance and null costs without drives", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2);
    const preview = await w.caller.nav.warpPreview({ toSector: 2 });
    expect(preview).toMatchObject({ reachable: true, visited: true, route: [1, 2], distance: 2, cost: null, tesseractCost: null });
    // No drive → no affordable jump; the drive-tech fields still ride the quote.
    expect(preview).toMatchObject({ canAfford: false, tesseractCanAfford: false, warpLevel: 0, warpOptimizerInstalled: false });
  });

  it("prices by drive level once installed", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 4);
    await withWarpDrive(w, 2); // level 2
    const preview = await w.caller.nav.warpPreview({ toSector: 4 });
    expect(preview.distance).toBe(4);
    expect(preview.cost).toBe(2); // ceil(4/2)
  });

  it("carries affordability on the quote — true with turns in the tank, false when drained (v2.0.4)", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 4);
    await withWarpDrive(w, 2); // level 2 → cost ceil(4/2) = 2
    const affordable = await w.caller.nav.warpPreview({ toSector: 4 });
    expect(affordable).toMatchObject({ cost: 2, canAfford: true, warpLevel: 2, warpOptimizerInstalled: false });
    expect(affordable.turnsRemaining).toBeGreaterThanOrEqual(2);

    // Drain the tank INSIDE the current cycle: the quote must report the
    // truth read-only — 1 turn remaining, cost 2, can't afford — without
    // triggering a lazy reset write.
    await db.update(players).set({ turns: 1, lastTurnReset: new Date() }).where(eq(players.id, w.playerId));
    const broke = await w.caller.nav.warpPreview({ toSector: 4 });
    expect(broke).toMatchObject({ cost: 2, canAfford: false, turnsRemaining: 1 });
    const [row] = await db.select().from(players).where(eq(players.id, w.playerId));
    expect(row!.turns).toBe(1); // preview stayed read-only
  });

  it("canAfford is the EXECUTE gate: an unvisited destination is never affordable (v2.0.8)", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2); // 1,2 visited; 3+ unknown
    await withWarpDrive(w, 2);

    // Security review A7 tightened this further: an unvisited destination no
    // longer even runs the BFS, so the quote comes back unreachable AND
    // unaffordable. The gate the playtest asked for is unchanged — canAfford
    // still means "warp will actually execute".
    const unknown = await w.caller.nav.warpPreview({ toSector: 4 });
    expect(unknown).toMatchObject({ reachable: false, visited: false, canAfford: false, tesseractCanAfford: false, cost: null });
    expect(unknown.turnsRemaining).toBeGreaterThan(0); // turns were never the blocker
    // The preview's promise holds: warp refuses exactly what canAfford refused.
    await expect(w.caller.nav.warp({ toSector: 4 })).rejects.toMatchObject({
      message: expect.stringContaining("visited"),
    });

    const known = await w.caller.nav.warpPreview({ toSector: 2 });
    expect(known).toMatchObject({ visited: true, canAfford: true });
    await expect(w.caller.nav.warp({ toSector: 2 })).resolves.toMatchObject({ player: { sectorNumber: 2 } });
  });

  it("the spawn sector is visited at join — a captain can always warp home", async () => {
    const w = await warpWorld();
    // Never re-enter sector 0 by move: walk out one hop and stay there.
    await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    const home = await w.caller.nav.warpPreview({ toSector: 0 });
    expect(home.visited).toBe(true);
  });

  // Security review A7 (2026-08-04): the preview is free — no turns, no
  // destination gate — and used to hand any integer straight to an unbounded
  // galaxy BFS. The search now only runs for a destination the player could
  // actually warp to.
  it("does not route to a sector that does not exist — no BFS, no error, just unreachable", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2);
    const preview = await w.caller.nav.warpPreview({ toSector: 99_999_999 });
    expect(preview).toMatchObject({ reachable: false, visited: false, route: [], distance: 0, cost: null });
  });

  it("does not route to a real but unvisited sector", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2); // 1,2 visited; 4 exists and is linked, but is not
    const preview = await w.caller.nav.warpPreview({ toSector: 4 });
    expect(preview).toMatchObject({ reachable: false, visited: false, route: [] });
    // …and the sector it CAN reach still quotes a full route.
    expect(await w.caller.nav.warpPreview({ toSector: 2 })).toMatchObject({ reachable: true, route: [1, 2] });
  });

  it("masks unvisited intermediate hops but keeps distance, cost and hazards (#501)", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2); // 1,2 visited the legitimate way
    await withWarpDrive(w, 1);
    // Sector 4 is visited (e.g. a scattered wormhole exit); 3 never was.
    await db.insert(sectorVisits).values({ playerId: w.playerId, sectorNumber: 4 });
    const preview = await w.caller.nav.warpPreview({ toSector: 4 });
    expect(preview).toMatchObject({ reachable: true, visited: true, distance: 4, cost: expect.any(Number) });
    expect(preview.routeMasked).toEqual([1, 2, null, 4]);
    // Old clients print `route` verbatim — the masked hop never leaks its number.
    expect(preview.route).toEqual([1, 2, MASKED_ROUTE_HOP, 4]);
    expect(preview.route).not.toContain(3);
  });

  it("still quotes the current sector as a zero-hop route", async () => {
    const w = await warpWorld();
    const preview = await w.caller.nav.warpPreview({ toSector: 0 });
    expect(preview).toMatchObject({ reachable: true, route: [], distance: 0 });
  });

  it("caps the route search well above any galaxy the generator can build", async () => {
    // ln(n) diameter on a 50k-sector world is ~29 hops; the cap is the bound
    // on SEQUENTIAL round trips one free query can cost.
    expect(ROUTE_MAX_HOPS).toBeLessThanOrEqual(64);
    expect(ROUTE_MAX_HOPS).toBeGreaterThanOrEqual(32);
    expect(ROUTE_MAX_NODES).toBeGreaterThan(0);
  });

  it("reports unreachable when the destination sits past the hop cap", async () => {
    // A 1-D chain longer than ROUTE_MAX_HOPS, every sector marked visited:
    // the destination is genuinely reachable, but not within the budget, so
    // the quote comes back unreachable rather than walking the whole line.
    const id = `warpcap-test-${randomUUID().slice(0, 8)}`;
    const length = ROUTE_MAX_HOPS + 5;
    await db
      .insert(galaxies)
      .values({ id, name: id, status: "active", sectorCount: length + 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
    await db.insert(sectors).values(
      Array.from({ length: length + 1 }, (_, n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
    );
    const links = [];
    for (let n = 0; n < length; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
    await db.insert(sectorLinks).values(links);

    const uid = `warpcap-uid-${randomUUID().slice(0, 14)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    const { player } = await caller.player.joinSeason({ seasonId: id });
    const { sectorVisits } = await import("@bbs/db");
    await db
      .insert(sectorVisits)
      .values(Array.from({ length: length + 1 }, (_, n) => ({ playerId: player.id, sectorNumber: n })))
      .onConflictDoNothing();

    expect(await caller.nav.warpPreview({ toSector: length })).toMatchObject({ reachable: false, visited: true, route: [] });
    // Inside the budget the same chain routes normally.
    expect(await caller.nav.warpPreview({ toSector: 3 })).toMatchObject({ reachable: true, distance: 3 });
  });
});

describe("nav.warp", () => {
  it("warps to a visited sector for ceil(dist/level) turns with no re-visit XP", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 3); // visits 1,2,3 (+XP), back at 0
    await withWarpDrive(w); // level 1
    const before = (await w.caller.player.me()).enrollment!.player;

    const result = await w.caller.nav.warp({ toSector: 3 });
    expect(result.route).toEqual([1, 2, 3]);
    expect(result.cost).toBe(3); // ceil(3/1)
    expect(result.player.sectorNumber).toBe(3);
    expect(result.player.turns).toBe(before.turns - 3);
    expect(result.xpAwarded).toBe(0); // every hop already visited
    expect(result.sector.number).toBe(3);
    // distanceTraveled: walkTo's 6 move hops (3 out + 3 back) + 3 warp hops.
    expect(result.player.seasonStats.distanceTraveled).toBe(before.seasonStats.distanceTraveled + 3);
  });

  it("awards first-visit XP for undiscovered hops along the route", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2); // 1,2 visited; 3 (port) and 4 not
    await db.insert((await import("@bbs/db")).sectorVisits).values({ playerId: w.playerId, sectorNumber: 4 }); // 4 "visited" via fixture
    await withWarpDrive(w);

    const before = (await w.caller.player.me()).enrollment!.player;
    const result = await w.caller.nav.warp({ toSector: 4 });
    // Hops 1,2 known; 3 is new (port +25) → 35; 4 was fixture-visited → 0.
    expect(result.xpAwarded).toBe(35);
    expect(result.player.xp).toBe(before.xp + 35);
  });

  it("rejects unvisited destinations, missing drives, and the current sector", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 1);
    await expect(w.caller.nav.warp({ toSector: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("warp drive"),
    });
    await withWarpDrive(w);
    await expect(w.caller.nav.warp({ toSector: 4 })).rejects.toMatchObject({
      message: expect.stringContaining("visited"),
    });
    await expect(w.caller.nav.warp({ toSector: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("#584 corp planet buoy: member warps to an unvisited corp-planet sector", async () => {
    const w = await warpWorld();
    await withWarpDrive(w);
    // Owner claims a planet in sector 5; mate has never been there.
    const ownerUid = `warp-own-${randomUUID().slice(0, 10)}`;
    const owner = callerFor(ownerUid);
    await owner.player.bootstrap({ displayName: `Own ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    const { player: ownerPlayer } = await owner.player.joinSeason({ seasonId: w.id });
    await db
      .update(players)
      .set({ credits: 2_000_000, xp: 250_000, level: 50, sectorNumber: 5 })
      .where(eq(players.id, ownerPlayer.id));
    const [pl] = await db
      .insert(planets)
      .values({ galaxyId: w.id, sectorNumber: 5, name: `Buoy-${randomUUID().slice(0, 4)}`, planetType: "terran" })
      .returning();
    await owner.planets.claim({ planetId: pl!.id });
    const { corp } = await owner.corps.create({ name: `BuoyCorp ${randomUUID().slice(0, 4)}` });

    // Mate joins at sector 0 with warp drive; sector 5 is NOT visited.
    const mateUid = `warp-mate-${randomUUID().slice(0, 10)}`;
    const mate = callerFor(mateUid);
    await mate.player.bootstrap({ displayName: `Mate ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    const { player: matePlayer } = await mate.player.joinSeason({ seasonId: w.id });
    await db
      .update(players)
      .set({ credits: 2_000_000, xp: DEFAULT_SHIP_CATALOG.drives.starnav.xpGates[1]! })
      .where(eq(players.id, matePlayer.id));
    await mate.corps.join({ corpId: corp.id });
    await mate.ship.buy({ classKey: "corestar_freighter" });
    await mate.ship.installDrive({ drive: "warp" });

    const preview = await mate.nav.warpPreview({ toSector: 5 });
    expect(preview).toMatchObject({
      visited: false,
      corpBuoy: true,
      allowed: true,
      reachable: true,
      canAfford: true,
    });

    const before = (await mate.player.me()).enrollment!.player;
    const result = await mate.nav.warp({ toSector: 5 });
    expect(result.player.sectorNumber).toBe(5);
    expect(result.player.turns).toBeLessThan(before.turns);
    // Arrival charts the destination (and hops) as visits.
    const [visit] = await db
      .select()
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, matePlayer.id), eq(sectorVisits.sectorNumber, 5)));
    expect(visit).toBeTruthy();
  });

  it("tesseract jumps cost a flat 25 turns and need the drive", async () => {
    const w = await warpWorld();
    await walkTo(w.caller, 2);
    await withWarpDrive(w);
    await expect(w.caller.nav.warp({ toSector: 2, useTesseract: true })).rejects.toMatchObject({
      message: expect.stringContaining("tesseract"),
    });

    // Fixture-grant a tesseract (tier-5 hull + level 100 is a season of play).
    const [ship] = await db
      .select()
      .from(ships)
      .where(eq(ships.playerId, w.playerId))
      .then((rows) => rows.filter((s) => s.active));
    const tech = { ...(ship!.upgrades as object), tesseract: { installed: true } };
    await db.update(ships).set({ upgrades: tech }).where(eq(ships.id, ship!.id));

    const before = (await w.caller.player.me()).enrollment!.player;
    const result = await w.caller.nav.warp({ toSector: 2, useTesseract: true });
    expect(result.cost).toBe(25);
    expect(result.player.turns).toBe(before.turns - 25);
    expect(result.player.sectorNumber).toBe(2);
    // A tesseract jump is ONE traversal regardless of map distance.
    expect(result.player.seasonStats.distanceTraveled).toBe(before.seasonStats.distanceTraveled + 1);
  });
});

describe("nav.scanner", () => {
  it("returns nothing without StarNav and tiers detail by level at range", async () => {
    const w = await warpWorld();
    const bare = await w.caller.nav.scanner();
    expect(bare).toMatchObject({ level: 0, range: 0, sectors: [] });

    await w.caller.ship.buy({ classKey: "corestar_freighter" });
    // Install L1 then upgrade to L3 (xp 10k covers gates 5k/10k... L3 needs 25k — stop at 2).
    await w.caller.ship.installDrive({ drive: "starnav" });
    const l1 = await w.caller.nav.scanner();
    expect(l1.level).toBe(1);
    expect(l1.range).toBe(1);
    // v2.0.5: the CURRENT sector rides along as a hop-0 entry (full detail).
    expect(l1.sectors.map((s) => s.number)).toEqual([0, 1]);
    expect(l1.sectors[0]).toMatchObject({ number: 0, distance: 0, detail: "full" });
    expect(l1.sectors[1]).toMatchObject({ number: 1, distance: 1, detail: "empty", portCount: null, playerCount: null });
    // Connections are restricted to the scanned set: sector 1 really links to
    // [0, 2], but 2 is beyond range — no intel leak.
    expect(l1.sectors[0]!.connections).toEqual([1]);
    expect(l1.sectors[1]!.connections).toEqual([0]);
    // Territory rides every entry (fixture sectors default to unincorporated).
    expect(l1.sectors.every((s) => s.territory === "unincorporated")).toBe(true);

    await w.caller.ship.installDrive({ drive: "starnav" }); // L2
    const l2 = await w.caller.nav.scanner();
    expect(l2.range).toBe(2);
    expect(l2.sectors.map((s) => s.number)).toEqual([0, 1, 2]);
    expect(l2.sectors.filter((s) => s.distance > 0).every((s) => s.detail === "empty")).toBe(true);
  });

  it("reveals POI counts and presence at higher levels", async () => {
    const w = await warpWorld();
    await w.caller.ship.buy({ classKey: "corestar_freighter" });
    await w.caller.ship.installDrive({ drive: "starnav" });
    // Fixture-set level 5 (XP gates cover a season's grind).
    const [ship] = await db
      .select()
      .from(ships)
      .where(eq(ships.playerId, w.playerId))
      .then((rows) => rows.filter((s) => s.active));
    const tech = { ...(ship!.upgrades as object), starNav: { installed: true, level: 5 } };
    await db.update(ships).set({ upgrades: tech }).where(eq(ships.id, ship!.id));

    // Move to sector 2 so the port at 3 sits 1 hop away (full detail).
    await w.caller.nav.move({ fromSector: 0, toSector: 1 });
    await w.caller.nav.move({ fromSector: 1, toSector: 2 });

    const sweep = await w.caller.nav.scanner();
    expect(sweep.level).toBe(5);
    expect(sweep.range).toBe(3);
    const byNumber = Object.fromEntries(sweep.sectors.map((s) => [s.number, s]));
    expect(byNumber[3]).toMatchObject({ detail: "full", portCount: 1, playerCount: 0, npcCount: 0, hostileNpcCount: 0 });
    expect(byNumber[4]).toMatchObject({ detail: "full" });
    expect(byNumber[5]).toMatchObject({ detail: "poi", portCount: 0, playerCount: null, hostileNpcCount: null }); // 3 hops: poi tier
    // Hop-0 current sector: full detail, and its playerCount EXCLUDES the scanner.
    expect(byNumber[2]).toMatchObject({ distance: 0, detail: "full", playerCount: 0, territory: "unincorporated" });
    // Adjacency for the whole chain, in-set only: 5 links back to 4 alone.
    expect(byNumber[2]!.connections).toEqual([1, 3]);
    expect(byNumber[5]!.connections).toEqual([4]);
  });

  it("The Cartographer's Dream (epic hull) sweeps one EFFECTIVE StarNav level deeper", async () => {
    const w = await warpWorld();
    // No StarNav at all: the Dream alone grants a level-1 sweep.
    const [starter] = await db
      .select()
      .from(ships)
      .where(eq(ships.playerId, w.playerId))
      .then((rows) => rows.filter((s) => s.active));
    await db.update(ships).set({ classKey: "cartographers_dream" }).where(eq(ships.id, starter!.id));
    const bare = await w.caller.nav.scanner();
    expect(bare.level).toBe(1);
    expect(bare.range).toBe(1);

    // StarNav L2 + mastery = an effective L3 sweep: range 3 (L2 alone stops
    // at 2) and the L3 detail table (poi at 1 hop; L2 saw only empty).
    const tech = { ...(starter!.upgrades as object), starNav: { installed: true, level: 2 } };
    await db.update(ships).set({ upgrades: tech }).where(eq(ships.id, starter!.id));
    const sweep = await w.caller.nav.scanner();
    expect(sweep.level).toBe(3);
    expect(sweep.range).toBe(3);
    expect(sweep.sectors.map((s) => s.number)).toEqual([0, 1, 2, 3]);
    const byNumber = Object.fromEntries(sweep.sectors.map((s) => [s.number, s]));
    expect(byNumber[0]).toMatchObject({ distance: 0, detail: "full" });
    expect(byNumber[1]).toMatchObject({ detail: "poi" });
    expect(byNumber[3]).toMatchObject({ detail: "empty" });
  });
});
