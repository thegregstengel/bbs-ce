/**
 * STARNAV chart control colouring over the real router and real Postgres.
 *
 *   - mine is LIVE and own-data only: owned / corp planets, held / corp-held
 *     ports, the captain's own deployables (ordnance qty + planted limpets +
 *     beacons) — another captain's units never count and never leak
 *   - enemy is AS LAST SEEN: recorded at poi+ sightings (arrival / active scan
 *     / sweep) with the viewer's corp AT that time; never at ghost/empty;
 *     another captain's chart is untouched; enemy deployables never make red
 *   - merge on the DB path: newer control replaces older, empty sweeps keep it
 *   - backfill: pre-chart visits get control; `--control-only` fills poi+
 *     rows lacking it; both idempotent
 *   - nav.scanner / nav.scan responses unchanged in shape and bytes
 *
 * Worlds are random-suffixed; config the move path reads is pinned at GALAXY
 * scope (the shared local dev DB carries test-polluted global rows).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  gameConfig,
  limpets,
  navBeacons,
  planets,
  players,
  ports,
  seasons,
  sectorChart,
  sectorLinks,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { createCallerFactory, sectorControlState, type ChartSector } from "@bbs/contracts";
import { DEFAULT_CONTRABAND_CATALOG, DEFAULT_SMUGGLING_CONFIG } from "@bbs/domain";
import { appRouter } from "../router.js";
import { writeChartSightings } from "../repos/chart.js";
import { backfillChartFromVisits } from "../repos/chartBackfill.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
vi.setConfig({ testTimeout: 60_000 });

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/**
 * A W-wide grid: n ↔ n+1 along rows, n ↔ n+W down columns. Port at 1, planets
 * at 2 (×2) and 3, nothing else — owners are set per test.
 */
async function gridWorld(count = 24, width = 8) {
  const id = `chart-ctl-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: count, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    Array.from({ length: count }, (_, n) => ({
      galaxyId: id,
      number: n,
      gridX: n % width,
      gridY: Math.floor(n / width),
      region: (n === 0 ? "fed_core" : "middle") as "fed_core" | "middle",
      territory: "unincorporated" as const,
    }))
  );
  const links: Array<{ galaxyId: string; fromSector: number; toSector: number }> = [];
  for (let n = 0; n < count; n++) {
    if ((n + 1) % width !== 0 && n + 1 < count) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
    if (n + width < count) links.push({ galaxyId: id, fromSector: n, toSector: n + width }, { galaxyId: id, fromSector: n + width, toSector: n });
  }
  await db.insert(sectorLinks).values(links);
  await db.insert(ports).values({ galaxyId: id, sectorNumber: 1, name: "Port One", archetype: "trade_hub" });
  await db.insert(planets).values([
    { galaxyId: id, sectorNumber: 2, name: "Two A", planetType: "terran" },
    { galaxyId: id, sectorNumber: 2, name: "Two B", planetType: "terran" },
    { galaxyId: id, sectorNumber: 3, name: "Three", planetType: "terran" },
  ]);
  await db.insert(gameConfig).values([
    { scope: `galaxy:${id}`, key: "contraband", value: DEFAULT_CONTRABAND_CATALOG, updatedBy: "chart-control-tests" },
    { scope: `galaxy:${id}`, key: "smuggling_config", value: DEFAULT_SMUGGLING_CONFIG, updatedBy: "chart-control-tests" },
  ]);
  return { id, count, width };
}

async function enroll(galaxyId: string, starNavLevel = 0) {
  const uid = `chart-ctl-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ctl ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 100_000, turns: 250 }).where(eq(players.id, player.id));
  if (starNavLevel > 0) {
    await db
      .update(ships)
      .set({ upgrades: { starNav: { installed: true, level: starNavLevel } } })
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  }
  return { caller, playerId: player.id };
}

const setCorp = (playerId: string, corpId: string | null) => db.update(players).set({ corpId }).where(eq(players.id, playerId));
const ownPlanets = (galaxyId: string, sectorNumber: number, ownerPlayerId: string | null) =>
  db.update(planets).set({ ownerPlayerId }).where(and(eq(planets.galaxyId, galaxyId), eq(planets.sectorNumber, sectorNumber)));
const holdPort = (galaxyId: string, sectorNumber: number, ownerCorpId: string | null, capturedByPlayerId: string | null) =>
  db.update(ports).set({ ownerCorpId, capturedByPlayerId }).where(and(eq(ports.galaxyId, galaxyId), eq(ports.sectorNumber, sectorNumber)));

async function chartRow(playerId: string, sectorNumber: number) {
  const [row] = await db.select().from(sectorChart).where(and(eq(sectorChart.playerId, playerId), eq(sectorChart.sectorNumber, sectorNumber)));
  return row ?? null;
}

async function chartSector(caller: ReturnType<typeof callerFor>, n: number): Promise<ChartSector | undefined> {
  return (await caller.nav.chart({})).sectors.find((s) => s.number === n);
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "chart-control-tests");
  await seedShipCatalog(db, "chart-control-tests");
  await seedProgressionConfig(db, "chart-control-tests");
});

describe("enemy control — as last seen", () => {
  it("arrival records enemy planets + ports with the viewer's corp AT sighting time; the read returns it as last seen", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const corpA = randomUUID();
    const corpB = randomUUID();
    await setCorp(a.playerId, corpA);
    await setCorp(b.playerId, corpB);
    await ownPlanets(w.id, 2, b.playerId);
    await holdPort(w.id, 1, corpB, b.playerId);

    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 2 });
    expect((await chartRow(a.playerId, 1))?.control).toMatchObject({ enemyPlanets: 0, enemyPorts: 1 });
    expect((await chartRow(a.playerId, 2))?.control).toMatchObject({ enemyPlanets: 2, enemyPorts: 0 });

    const two = (await chartSector(a.caller, 2))!;
    expect(two.enemyControl).toMatchObject({ planets: 2, ports: 0 });
    expect(Date.parse(two.enemyControl!.at)).not.toBeNaN();
    expect(sectorControlState(two)).toBe("enemy");
    // Never names a holder.
    expect(JSON.stringify(two)).not.toContain(b.playerId);
    expect(JSON.stringify(two)).not.toContain(corpB);

    // B joins A's corp AFTER the sighting: the chart still says what A saw
    // (red), while the live own-side marks already count it (blue) → contested.
    await setCorp(b.playerId, corpA);
    const after = (await chartSector(a.caller, 2))!;
    expect(after.enemyControl).toMatchObject({ planets: 2 });
    expect(after.corpPlanets).toBe(2);
    expect(sectorControlState(after)).toBe("contested");
    // A fresh look re-reads with the corp as it stands now: no enemy.
    await a.caller.nav.move({ fromSector: 2, toSector: 3 });
    await a.caller.nav.move({ fromSector: 3, toSector: 2 });
    const relook = (await chartSector(a.caller, 2))!;
    expect(relook.enemyControl).toMatchObject({ planets: 0, ports: 0 });
    expect(sectorControlState(relook)).toBe("mine");
  });

  it("corpmates and the viewer's own holdings are never enemy; a corpless viewer sees every other holder as enemy", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    const mate = await enroll(w.id);
    const corp = randomUUID();
    await setCorp(a.playerId, corp);
    await setCorp(mate.playerId, corp);
    await db.update(planets).set({ ownerPlayerId: a.playerId }).where(and(eq(planets.galaxyId, w.id), eq(planets.name, "Two A")));
    await db.update(planets).set({ ownerPlayerId: mate.playerId }).where(and(eq(planets.galaxyId, w.id), eq(planets.name, "Two B")));
    await holdPort(w.id, 1, corp, mate.playerId);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 2 });
    const page = await a.caller.nav.chart({});
    const one = page.sectors.find((s) => s.number === 1)!;
    const two = page.sectors.find((s) => s.number === 2)!;
    expect(one).toMatchObject({ portsHeld: 1, corpPortsHeld: 1, enemyControl: { planets: 0, ports: 0 } });
    expect(two).toMatchObject({ ownedPlanets: 1, corpPlanets: 1, enemyControl: { planets: 0, ports: 0 } });
    expect(sectorControlState(one)).toBe("mine");
    expect(sectorControlState(two)).toBe("mine");

    // The same sectors seen by a corpless captain: every holding is enemy.
    const loner = await enroll(w.id);
    await loner.caller.nav.move({ fromSector: 0, toSector: 1 });
    await loner.caller.nav.move({ fromSector: 1, toSector: 2 });
    expect((await chartRow(loner.playerId, 1))?.control).toMatchObject({ enemyPorts: 1 });
    expect((await chartRow(loner.playerId, 2))?.control).toMatchObject({ enemyPlanets: 2 });
  });

  it("the sweep records control at the FULL tier only — never at poi, empty or ghost — and the active scan records it at scan", async () => {
    const w = await gridWorld(40);
    const other = await enroll(w.id);
    await ownPlanets(w.id, 2, other.playerId);
    await ownPlanets(w.id, 3, other.playerId);
    const a = await enroll(w.id, 4); // range 3: full @1, poi @2, empty @3, ghosts beyond
    const sweep = await a.caller.nav.scanner();
    for (const s of sweep.sectors) {
      const row = await chartRow(a.playerId, s.number);
      if (s.detail !== "full") expect(row?.control, `${s.detail} ${s.number}`).toBeNull();
      else expect(row?.control, `full ${s.number}`).toMatchObject({ enemyPlanets: s.number === 2 ? 2 : s.number === 3 ? 1 : 0 });
    }
    for (const g of sweep.ghostContacts) expect((await chartRow(a.playerId, g.number))?.control).toBeNull();

    const s = await enroll(w.id, 2);
    await s.caller.nav.scan({ radius: 3 });
    expect((await chartRow(s.playerId, 3))?.control).toMatchObject({ enemyPlanets: 1, enemyPorts: 0 });
  });

  it("masking: a captain who never resolved a sector at poi+ gets enemyControl null; another captain's chart is untouched", async () => {
    const w = await gridWorld(40);
    const owner = await enroll(w.id);
    await ownPlanets(w.id, 2, owner.playerId);
    const watcher = await enroll(w.id);
    const dim = await enroll(w.id, 1); // range 1, empty tier only
    const rowsBefore = await db.select().from(sectorChart).where(eq(sectorChart.playerId, watcher.playerId));

    await dim.caller.nav.scanner();
    await dim.caller.nav.move({ fromSector: 0, toSector: 1 }); // arrival at 1 (poi+), sweep sees 2 at empty
    await dim.caller.nav.scanner();
    const page = await dim.caller.nav.chart({});
    const two = page.sectors.find((s) => s.number === 2);
    expect(two?.detail).toBe("empty");
    expect(two?.enemyControl).toBeNull();
    expect(sectorControlState(two!)).toBe("unexplored");
    // Sectors never known are not returned at all (the §8 rule) — so no control either.
    expect(page.sectors.some((s) => s.number === 20)).toBe(false);

    // The watcher's chart didn't move an inch.
    const rowsAfter = await db.select().from(sectorChart).where(eq(sectorChart.playerId, watcher.playerId));
    expect(rowsAfter).toEqual(rowsBefore);
    for (const s of (await watcher.caller.nav.chart({})).sectors) expect(s.enemyControl ?? null).toBeNull();
  });

  it("merge on the DB path: a newer control replaces an older one; an empty sweep and a stale write never clear or roll it back", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id, 1);
    const T0 = "2026-10-20T10:00:00.000Z";
    const T1 = "2026-10-20T11:00:00.000Z";
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [{ sectorNumber: 9, detail: "full", seenAt: T0, control: { enemyPlanets: 2, enemyPorts: 1, at: T0 } }])
    );
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [
        { sectorNumber: 9, detail: "poi", seenAt: T1, control: { enemyPlanets: 0, enemyPorts: 1, at: T1 } },
        { sectorNumber: 9, detail: "empty", seenAt: T1, control: { enemyPlanets: 9, enemyPorts: 9, at: T1 } },
        { sectorNumber: 9, detail: "scan", seenAt: T0, control: { enemyPlanets: 7, enemyPorts: 7, at: T0 } },
      ])
    );
    const nine = await chartRow(a.playerId, 9);
    // full ↔ scan are peers: the label follows the latest equal-rank sighting; control does not.
    expect(nine).toMatchObject({ detail: "scan", control: { enemyPlanets: 0, enemyPorts: 1, at: T1 } });
    expect(nine!.seenAt.toISOString()).toBe(T0);

    // A real empty sweep over a sector with control keeps it.
    await a.caller.nav.move({ fromSector: 0, toSector: 1 }); // full + control for 1
    const one = (await chartRow(a.playerId, 1))!.control;
    expect(one).not.toBeNull();
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    await a.caller.nav.scanner(); // level 1: 1 at empty tier
    expect((await chartRow(a.playerId, 1))!.control).toEqual(one);
  });

  it("`since` sees a refreshed control even when the resolution stamp does not move", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [{ sectorNumber: 9, detail: "full", seenAt: "2026-10-20T10:00:00.000Z" }])
    );
    const first = await a.caller.nav.chart({});
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [
        { sectorNumber: 9, detail: "poi", seenAt: new Date().toISOString(), control: { enemyPlanets: 1, enemyPorts: 0, at: new Date().toISOString() } },
      ])
    );
    const diff = await a.caller.nav.chart({ since: first.asOf });
    expect(diff.sectors.find((s) => s.number === 9)?.enemyControl).toMatchObject({ planets: 1, ports: 0 });
  });
});

describe("sweep control is FULL-tier only", () => {
  it("a poi-tier sweep leaves control null / unchanged; a full-tier sweep sets it", async () => {
    const w = await gridWorld(40);
    const other = await enroll(w.id);
    await ownPlanets(w.id, 2, other.playerId); // sector 2 = 2 hops from spawn 0
    const a = await enroll(w.id, 4); // L4: full @1 hop, poi @2 hops
    const lo = await a.caller.nav.scanner();
    expect(lo.sectors.find((s) => s.number === 2)?.detail).toBe("poi");
    expect((await chartRow(a.playerId, 2))?.control).toBeNull();
    expect((await chartSector(a.caller, 2))?.enemyControl).toBeNull();

    // A dated control already on the row: a poi-tier sweep must not touch it.
    const T0 = "2026-10-19T09:00:00.000Z";
    await db.update(sectorChart).set({ control: { enemyPlanets: 7, enemyPorts: 7, at: T0 } }).where(and(eq(sectorChart.playerId, a.playerId), eq(sectorChart.sectorNumber, 2)));
    await a.caller.nav.scanner();
    expect((await chartRow(a.playerId, 2))?.control).toEqual({ enemyPlanets: 7, enemyPorts: 7, at: T0 });

    // L5: 2 hops is now the full tier — the sweep refreshes control.
    await db.update(ships).set({ upgrades: { starNav: { installed: true, level: 5 } } }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const hi = await a.caller.nav.scanner();
    expect(hi.sectors.find((s) => s.number === 2)?.detail).toBe("full");
    const after = (await chartRow(a.playerId, 2))?.control as { enemyPlanets: number; enemyPorts: number; at: string };
    expect(after).toMatchObject({ enemyPlanets: 2, enemyPorts: 0 });
    expect(Date.parse(after.at)).toBeGreaterThan(Date.parse(T0));
  });
});

describe("mine — live, own data only", () => {
  it("myDeployables counts the captain's own ordnance qty + planted limpets + beacons; nobody else's count or leak, and they never make a sector enemy", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id, 2);
    const b = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await db.insert(deployables).values([
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: a.playerId, kind: "mine", quantity: 3 },
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: a.playerId, kind: "fighter", quantity: 2, expiresAt: new Date(Date.now() - 60_000) }, // expired
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: b.playerId, kind: "mine", quantity: 50 },
      { galaxyId: w.id, sectorNumber: 9, ownerPlayerId: b.playerId, kind: "fighter", quantity: 50 },
    ]);
    await db.insert(limpets).values([
      { galaxyId: w.id, ownerPlayerId: a.playerId, state: "planted", plantedSector: 1 },
      { galaxyId: w.id, ownerPlayerId: b.playerId, state: "planted", plantedSector: 1 },
    ]);
    await db.insert(navBeacons).values([
      { galaxyId: w.id, sectorNumber: 1, playerId: a.playerId, message: "mine" },
      { galaxyId: w.id, sectorNumber: 1, playerId: b.playerId, message: "theirs" },
    ]);
    // A sees sector 9 (only B's fighters there) at scan rank.
    await a.caller.nav.move({ fromSector: 1, toSector: 9 });
    await a.caller.nav.scan({ radius: 1 });

    const page = await a.caller.nav.chart({});
    const one = page.sectors.find((s) => s.number === 1)!;
    expect(one.myDeployables).toBe(3 + 1 + 1);
    expect(sectorControlState(one)).toBe("mine");
    const nine = page.sectors.find((s) => s.number === 9)!;
    expect(nine.myDeployables).toBe(0);
    expect(nine.enemyControl).toMatchObject({ planets: 0, ports: 0 });
    expect(sectorControlState(nine)).toBe("explored");
    // Owner of anything never leaks into A's chart, stored or served.
    expect(JSON.stringify(page)).not.toContain(b.playerId);
    const stored = await db.select().from(sectorChart).where(eq(sectorChart.playerId, a.playerId));
    expect(JSON.stringify(stored)).not.toContain(b.playerId);
  });

  it("corpPortsHeld is the corp-held subset a corpmate took; the captain's own capture is portsHeld only", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    const corp = randomUUID();
    await setCorp(a.playerId, corp);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await holdPort(w.id, 1, corp, a.playerId);
    expect(await chartSector(a.caller, 1)).toMatchObject({ portsHeld: 1, corpPortsHeld: 0 });
    await holdPort(w.id, 1, corp, randomUUID());
    expect(await chartSector(a.caller, 1)).toMatchObject({ portsHeld: 1, corpPortsHeld: 1 });
    await holdPort(w.id, 1, randomUUID(), randomUUID());
    expect(await chartSector(a.caller, 1)).toMatchObject({ portsHeld: 0, corpPortsHeld: 0 });
  });
});

describe("backfill never writes control (v3.0.1 leak fix)", () => {
  it("pre-chart visits to an enemy-held sector backfill as explored — no control, never enemy", async () => {
    const w = await gridWorld(16, 4);
    const a = await enroll(w.id);
    const other = await enroll(w.id);
    await ownPlanets(w.id, 2, other.playerId);
    await holdPort(w.id, 5, randomUUID(), other.playerId);
    await db.delete(sectorChart).where(eq(sectorChart.playerId, a.playerId));
    const visitedAt = new Date("2026-09-01T12:00:00Z");
    await db
      .insert(sectorVisits)
      .values([2, 5].map((n) => ({ playerId: a.playerId, sectorNumber: n, firstVisitedAt: visitedAt, lastVisitedAt: visitedAt })))
      .onConflictDoNothing();
    const first = await backfillChartFromVisits(db, { galaxyId: w.id });
    expect(first.written).toBeGreaterThanOrEqual(2);
    for (const n of [2, 5]) {
      const row = await chartRow(a.playerId, n);
      expect(row).toMatchObject({ detail: "poi", control: null });
      expect(row!.seenAt.toISOString()).toBe(visitedAt.toISOString());
      expect(sectorControlState((await chartSector(a.caller, n))!)).toBe("explored");
    }
    expect((await backfillChartFromVisits(db, { galaxyId: w.id })).written).toBe(0);
  });
});

describe("2.x responses unchanged", () => {
  it("nav.scanner and nav.scan are byte-identical across runs with enemy holdings in range, and carry no new keys", async () => {
    const w = await gridWorld(40);
    const other = await enroll(w.id);
    await ownPlanets(w.id, 2, other.playerId);
    await holdPort(w.id, 1, randomUUID(), other.playerId);
    const a = await enroll(w.id, 5);
    const first = await a.caller.nav.scanner();
    const second = await a.caller.nav.scanner();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(Object.keys(first).sort()).toEqual(["ghostContacts", "level", "range", "sectors"]);
    for (const s of first.sectors) {
      expect(Object.keys(s)).not.toContain("control");
      expect(Object.keys(s)).not.toContain("enemyControl");
    }
    const scanA = await a.caller.nav.scan({ radius: 2 });
    const scanB = await a.caller.nav.scan({ radius: 2 });
    const strip = (r: typeof scanA) => JSON.stringify({ radius: r.radius, sensors: r.sensors, sectors: r.sectors });
    expect(strip(scanB)).toBe(strip(scanA));
    expect(Object.keys(scanA).sort()).toEqual(["player", "radius", "sectors", "sensors"]);
    for (const s of scanA.sectors) expect(Object.keys(s).sort()).toEqual(
      ["number", "distance", "region", "playerName", "portCount", "planetCount", "landmarkCount", "playerCount", "npcCount", "hazardTypes", "deployables"].sort()
    );
  });
});

describe("#589 — a server-side clear reaches an open chart", () => {
  it("nulling control via raw SQL re-ships the row on the next `since` refresh with enemyControl null", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    await ownPlanets(w.id, 2, b.playerId);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 2 });

    const loaded = await a.caller.nav.chart({});
    expect(loaded.sectors.find((s) => s.number === 2)?.enemyControl).toMatchObject({ planets: 2 });
    // Nothing changed since: the diff is empty.
    expect((await a.caller.nav.chart({ since: loaded.asOf })).sectors).toEqual([]);

    // The 2026-10-21 data fix, by hand: control nulled, every other stamp untouched.
    await new Promise((r) => setTimeout(r, 5));
    await db.execute(sql`update sector_chart set control = null where player_id = ${a.playerId} and sector_number = 2`);

    const diff = await a.caller.nav.chart({ since: loaded.asOf });
    expect(diff.sectors.map((s) => s.number)).toEqual([2]);
    const two = diff.sectors[0]!;
    expect(two.enemyControl).toBeNull();
    expect(sectorControlState(two)).not.toBe("enemy");
    // ...and once delivered it does not repeat.
    expect((await a.caller.nav.chart({ since: diff.asOf })).sectors).toEqual([]);
  });

  it("only a real change bumps the revision: a no-op rewrite never re-ships", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    const before = (await chartRow(a.playerId, 1))!;
    await new Promise((r) => setTimeout(r, 5));
    await db.execute(sql`update sector_chart set detail = detail where player_id = ${a.playerId} and sector_number = 1`);
    expect((await chartRow(a.playerId, 1))!.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    await db.execute(sql`update sector_chart set hazards = array['ion_storm'] where player_id = ${a.playerId} and sector_number = 1`);
    expect((await chartRow(a.playerId, 1))!.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  });

  it("the revision orders the full load too: the freshest write leads page one, no row repeats", async () => {
    const w = await gridWorld();
    const a = await enroll(w.id);
    for (const [f, t] of [[0, 1], [1, 2], [2, 3], [3, 11]] as const) await a.caller.nav.move({ fromSector: f, toSector: t });
    await new Promise((r) => setTimeout(r, 5));
    await db.execute(sql`update sector_chart set hazards = array['ion_storm'] where player_id = ${a.playerId} and sector_number = 2`);
    const all = (await a.caller.nav.chart({})).sectors.map((s) => s.number);
    expect(all[0]).toBe(2);
    expect(new Set(all).size).toBe(all.length);
  });
});
