/**
 * STARNAV 2002 chart — E11 leg 1 (starnav-spec v1.0 §3 / §7 / §8 / §11) over
 * the real router + real Postgres.
 *
 *   - the upserts inside movePlayer / scanSectors / scannerData / buyIntel
 *   - never-downgrade on upsert (domain rule, DB path)
 *   - §8 masking as a property over random visit sets
 *   - keyset paging completeness + `since` diffs
 *   - nav.scanner / nav.scan responses byte-identical with the chart writing
 *   - navExtras.setNote 60 / 10 min soft limit
 *   - the §8 payload measurement on a synthetic 16k-sector chart
 *
 * Worlds are random-suffixed; every write is player/galaxy-scoped.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameLog,
  hazards,
  landmarks,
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
import { CHART_PAGE_SIZE, createCallerFactory, type ChartSector } from "@bbs/contracts";
import { DEFAULT_CONTRABAND_CATALOG, DEFAULT_SMUGGLING_CONFIG } from "@bbs/domain";
import { appRouter } from "../router.js";
import { writeChartSightings } from "../repos/chart.js";
import { NOTE_SAVE_LIMIT } from "../repos/navExtras.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

// Worlds here run to 16k sectors; the default 5 s budget is for keyed reads.
vi.setConfig({ testTimeout: 120_000 });

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Deterministic LCG — the property walks are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function insertChunked<T>(rows: T[], write: (chunk: T[]) => Promise<unknown>, size = 1000) {
  for (let i = 0; i < rows.length; i += size) await write(rows.slice(i, i + size));
}

/**
 * A W-wide grid of `count` sectors: n ↔ n+1 along rows, n ↔ n+W down columns,
 * plus a one-way chord 0 → last. Port (research, sells intel) at 0, port at 1,
 * planet at 2, landmark at 3, hazards at 2 and 5, a bestowed name on 2.
 */
async function gridWorld(count: number, width = 8, prefix = "chart-test") {
  const id = `${prefix}-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: count, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await insertChunked(
    Array.from({ length: count }, (_, n) => ({
      galaxyId: id,
      number: n,
      gridX: n % width,
      gridY: Math.floor(n / width),
      region: (n === 0 ? "fed_core" : "middle") as "fed_core" | "middle",
      territory: (n % 3 === 0 ? "federation" : "unincorporated") as "federation" | "unincorporated",
      playerName: n === 2 ? "Vega's Folly" : null,
    })),
    (chunk) => db.insert(sectors).values(chunk)
  );
  const links: Array<{ galaxyId: string; fromSector: number; toSector: number }> = [];
  const both = (a: number, b: number) => {
    links.push({ galaxyId: id, fromSector: a, toSector: b }, { galaxyId: id, fromSector: b, toSector: a });
  };
  for (let n = 0; n < count; n++) {
    if ((n + 1) % width !== 0 && n + 1 < count) both(n, n + 1);
    if (n + width < count) both(n, n + width);
  }
  if (count > 2) links.push({ galaxyId: id, fromSector: 0, toSector: count - 1 });
  await insertChunked(links, (chunk) => db.insert(sectorLinks).values(chunk));
  await db.insert(ports).values([
    { galaxyId: id, sectorNumber: 0, name: "Research Zero", archetype: "research_port" },
    { galaxyId: id, sectorNumber: 1, name: "Port One", archetype: "trade_hub" },
  ]);
  await db.insert(planets).values({ galaxyId: id, sectorNumber: 2, name: "Terra Two", planetType: "terran" });
  await db.insert(landmarks).values({ galaxyId: id, sectorNumber: 3, landmarkType: "ruins", name: "Old Ruins" });
  await db.insert(hazards).values([
    { galaxyId: id, sectorNumber: 2, hazardType: "asteroid_field", damage: 10 },
    { galaxyId: id, sectorNumber: 5, hazardType: "ion_storm", damage: 10 },
  ]);
  // Inert hazards: this suite asserts chart writes, not damage rolls. The
  // smuggling pair is pinned per galaxy too (the shared local dev DB carries
  // test-polluted GLOBAL rows that fail the §7.1 validator and would refuse
  // every nav.move; galaxy scope wins in getSmugglingConfig).
  const { gameConfig } = await import("@bbs/db");
  await db.insert(gameConfig).values([
    {
      scope: `galaxy:${id}`,
      key: "hazard_damage",
      value: {
        types: {
          asteroid_field: { triggerChancePct: 0, damageMin: 10, damageMax: 20, effect: "shield_damage" },
          ion_storm: { triggerChancePct: 0, damageMin: 10, damageMax: 20, effect: "shield_damage" },
        },
        warpTransitChanceMultiplier: 0.25,
      },
      updatedBy: "chart-tests",
    },
    { scope: `galaxy:${id}`, key: "contraband", value: DEFAULT_CONTRABAND_CATALOG, updatedBy: "chart-tests" },
    { scope: `galaxy:${id}`, key: "smuggling_config", value: DEFAULT_SMUGGLING_CONFIG, updatedBy: "chart-tests" },
  ]);
  return { id, count, width };
}

async function enroll(galaxyId: string, starNavLevel = 0) {
  const uid = `chart-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Chart ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 100_000, turns: 250 }).where(eq(players.id, player.id));
  if (starNavLevel > 0) await setStarNav(player.id, starNavLevel);
  return { uid, caller, playerId: player.id };
}

async function setStarNav(playerId: string, level: number) {
  await db
    .update(ships)
    .set({ upgrades: { starNav: { installed: true, level } } })
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

async function chartRow(playerId: string, sectorNumber: number) {
  const [row] = await db
    .select()
    .from(sectorChart)
    .where(and(eq(sectorChart.playerId, playerId), eq(sectorChart.sectorNumber, sectorNumber)));
  return row ?? null;
}

async function knownSet(playerId: string): Promise<Set<number>> {
  const [v, c] = await Promise.all([
    db.select({ n: sectorVisits.sectorNumber }).from(sectorVisits).where(eq(sectorVisits.playerId, playerId)),
    db.select({ n: sectorChart.sectorNumber }).from(sectorChart).where(eq(sectorChart.playerId, playerId)),
  ]);
  return new Set([...v.map((r) => r.n), ...c.map((r) => r.n)]);
}

const SCANNER_SECTOR_KEYS = [
  "number",
  "distance",
  "detail",
  "region",
  "territory",
  "gridX",
  "gridY",
  "connections",
  "portCount",
  "tradingPostCount",
  "planetCount",
  "landmarkCount",
  "playerCount",
  "npcCount",
  "hostileNpcCount",
].sort();
const SCAN_SECTOR_KEYS = ["number", "distance", "region", "playerName", "portCount", "planetCount", "landmarkCount", "playerCount", "npcCount", "hazardTypes", "deployables"].sort();

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "chart-tests");
  await seedShipCatalog(db, "chart-tests");
  await seedProgressionConfig(db, "chart-tests");
});

describe("chart upserts ride the existing procedures", () => {
  it("arrival writes a full-equivalent row: static facts, every neighbor, POI counts, the sector's hazards", async () => {
    const w = await gridWorld(24);
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 2 });
    const row = await chartRow(a.playerId, 2);
    expect(row).toMatchObject({
      detail: "full",
      region: "middle",
      territory: "unincorporated",
      gridX: 2,
      gridY: 0,
      links: [1, 3, 10],
      poi: { ports: 0, tradingPosts: 0, planets: 1, landmarks: 0 },
      hazards: ["asteroid_field"],
      deployables: [],
      live: null,
    });
    // The spawn sector got no row (nobody "arrived" there) — only the visits.
    expect(await chartRow(a.playerId, 0)).toBeNull();
    expect((await chartRow(a.playerId, 1))?.poi).toEqual({ ports: 1, tradingPosts: 0, planets: 0, landmarks: 0 });
  });

  it("the passive sweep persists every resolved sector at its tier and ghost contacts as `ghost`", async () => {
    const w = await gridWorld(40);
    const a = await enroll(w.id, 4); // range 3; full @1, poi @2, empty @3, ghost ring beyond
    const sweep = await a.caller.nav.scanner();
    expect(sweep.range).toBe(3);
    expect(sweep.ghostContacts.length).toBeGreaterThan(0);
    for (const s of sweep.sectors) {
      const row = await chartRow(a.playerId, s.number);
      expect(row, `sector ${s.number}`).not.toBeNull();
      expect(row!.detail).toBe(s.detail);
      expect(row!.gridX).toBe(s.gridX);
      expect(row!.links).toEqual(s.connections);
      if (s.detail === "empty") expect(row!.poi).toBeNull();
      else expect(row!.poi).toEqual({ ports: s.portCount, tradingPosts: s.tradingPostCount, planets: s.planetCount, landmarks: s.landmarkCount });
      if (s.detail === "full") expect(row!.live).toMatchObject({ players: s.playerCount, npcs: s.npcCount, hostileNpcs: s.hostileNpcCount });
      else expect(row!.live).toBeNull();
    }
    for (const g of sweep.ghostContacts) {
      const row = await chartRow(a.playerId, g.number);
      // Number only: no region, no grid, no links, no counts.
      expect(row).toMatchObject({ detail: "ghost", region: null, gridX: null, gridY: null, links: [], poi: null, live: null });
    }
  });

  it("an active scan persists as `scan` with hazards + deployables kind/qty only; buyIntel persists `poi` rows", async () => {
    const w = await gridWorld(24);
    const a = await enroll(w.id, 2);
    const { deployables } = await import("@bbs/db");
    const b = await enroll(w.id);
    await db.insert(deployables).values({ galaxyId: w.id, sectorNumber: 1, ownerPlayerId: b.playerId, kind: "mine", quantity: 4 });

    const scan = await a.caller.nav.scan({ radius: 2 });
    const one = scan.sectors.find((s) => s.number === 1)!;
    const row1 = await chartRow(a.playerId, 1);
    expect(row1).toMatchObject({ detail: "scan", region: "middle", gridX: 1, gridY: 0, hazards: [], poi: { ports: 1, tradingPosts: null, planets: 0, landmarks: 0 } });
    expect(row1!.live).toMatchObject({ players: one.playerCount, npcs: one.npcCount, hostileNpcs: null });
    if (one.deployables) expect(row1!.deployables).toEqual(one.deployables);
    // Owner never stored.
    expect(JSON.stringify(row1!.deployables)).not.toContain(b.playerId);
    expect((await chartRow(a.playerId, 2))?.hazards).toEqual(["asteroid_field"]);

    // Intel (docked at the research port in sector 0): the five nearest unknown sectors become `poi` rows.
    const intel = await a.caller.portServices.buyIntel();
    for (const r of intel.revealed) {
      const row = await chartRow(a.playerId, r.number);
      expect(row, `revealed ${r.number}`).not.toBeNull();
      expect(["poi", "full", "scan"]).toContain(row!.detail); // never below poi (a scan may already hold it)
      expect(row!.gridX).not.toBeNull();
      expect(row!.poi).toMatchObject({ ports: r.hasPort ? expect.any(Number) : 0, planets: r.hasPlanet ? expect.any(Number) : 0 });
    }
  });

  it("never-downgrade on upsert: a later empty sweep keeps a full row; the DB path matches the domain rule", async () => {
    const w = await gridWorld(24);
    const a = await enroll(w.id, 1); // range 1, empty tier
    await a.caller.nav.move({ fromSector: 0, toSector: 1 }); // full row for 1
    const full = await chartRow(a.playerId, 1);
    expect(full?.detail).toBe("full");
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    const sweep = await a.caller.nav.scanner();
    expect(sweep.sectors.find((s) => s.number === 1)?.detail).toBe("empty");
    const after = await chartRow(a.playerId, 1);
    expect(after).toMatchObject({ detail: "full", poi: full!.poi, seenAt: full!.seenAt });

    // Direct path: full → empty → poi keeps full; links accumulate.
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [
        { sectorNumber: 9, detail: "full", seenAt: "2026-10-20T10:00:00.000Z", region: "middle", links: [1], poi: { ports: 2, tradingPosts: 0, planets: 0, landmarks: 0 }, live: { players: 1, npcs: 0, hostileNpcs: 0, seenAt: "2026-10-20T10:00:00.000Z" } },
      ])
    );
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [
        { sectorNumber: 9, detail: "empty", seenAt: "2026-10-20T11:00:00.000Z", region: "WRONG", links: [17] },
        { sectorNumber: 9, detail: "poi", seenAt: "2026-10-20T12:00:00.000Z", poi: { ports: 1, tradingPosts: null, planets: 0, landmarks: 0 } },
      ])
    );
    const nine = await chartRow(a.playerId, 9);
    expect(nine).toMatchObject({ detail: "full", region: "middle", links: [1, 17], poi: { ports: 1, tradingPosts: 0, planets: 0, landmarks: 0 } });
    expect(nine!.seenAt.toISOString()).toBe("2026-10-20T10:00:00.000Z");
    expect(nine!.live).toMatchObject({ players: 1 });
    // And the CHECK refuses garbage detail outright.
    await expect(
      db.execute(sql`insert into sector_chart (player_id, sector_number, detail, seen_at) values (${a.playerId}, 999, 'vivid', now())`)
    ).rejects.toMatchObject({ cause: { constraint_name: "sector_chart_detail" } });
  });

  it("nav.scanner and nav.scan responses are byte-identical with the chart writing underneath them", async () => {
    const w = await gridWorld(40);
    const a = await enroll(w.id, 5);
    const first = await a.caller.nav.scanner();
    const second = await a.caller.nav.scanner(); // chart rows now exist for everything in range
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(Object.keys(first).sort()).toEqual(["ghostContacts", "level", "range", "sectors"]);
    for (const s of first.sectors) expect(Object.keys(s).sort()).toEqual(SCANNER_SECTOR_KEYS);
    for (const g of first.ghostContacts) expect(Object.keys(g).sort()).toEqual(["bearing", "number"]);

    const scanA = await a.caller.nav.scan({ radius: 3 });
    const scanB = await a.caller.nav.scan({ radius: 3 });
    const strip = (r: typeof scanA) => JSON.stringify({ radius: r.radius, sensors: r.sensors, sectors: r.sectors });
    expect(strip(scanB)).toBe(strip(scanA));
    expect(Object.keys(scanA).sort()).toEqual(["player", "radius", "sectors", "sensors"]);
    for (const s of scanA.sectors) expect(Object.keys(s).sort()).toEqual(SCAN_SECTOR_KEYS);
  });
});

describe("nav.chart", () => {
  it("level / range / layers follow the effective sensors; the sweep rides every cursor-less call", async () => {
    const w = await gridWorld(24);
    const a = await enroll(w.id);
    const dark = await a.caller.nav.chart({});
    expect(dark).toMatchObject({ level: 0, range: 0, layersUnlocked: ["chart", "trail"], me: { sector: 0, gridX: 0, gridY: 0 }, nextCursor: null });
    expect(dark.sweep).toEqual({ level: 0, range: 0, sectors: [], ghostContacts: [] });
    // The spawn visit is the only known sector.
    expect(dark.sectors.map((s) => s.number)).toEqual([0]);
    expect(dark.sectors[0]).toMatchObject({ visited: true, detail: "empty", seenAt: null, gridX: 0, gridY: 0, region: "fed_core", links: [], portsHeld: 0, name: null });

    await setStarNav(a.playerId, 3);
    const lit = await a.caller.nav.chart({ since: dark.asOf });
    expect(lit.level).toBe(3);
    expect(lit.layersUnlocked).toEqual(["chart", "trail", "sweep", "hazards", "ports"]);
    expect(lit.sweep?.sectors.length).toBeGreaterThan(1);
    // The sweep wrote rows under this page's asOf: they are in the diff.
    const swept = new Set(lit.sweep!.sectors.map((s) => s.number));
    for (const n of swept) expect(lit.sectors.some((s) => s.number === n)).toBe(true);
    // Links only between known ends — never to a sector outside the chart.
    const known = await knownSet(a.playerId);
    for (const s of lit.sectors) for (const l of s.links) expect(known.has(l)).toBe(true);
    expect(await a.caller.nav.chart({ cursor: "not-a-cursor" }).catch((e: { code: string }) => e.code)).toBe("BAD_REQUEST");
    expect(await a.caller.nav.chart({ since: "yesterday-ish" }).catch((e: { code: string }) => e.code)).toBe("BAD_REQUEST");
  });

  it("carries the captain's own visit facts and ownership marks", async () => {
    const w = await gridWorld(24);
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 2 });
    await a.caller.navExtras.setNote({ sectorNumber: 2, note: "home", favorite: true, tag: "base" });
    await db.update(planets).set({ ownerPlayerId: a.playerId }).where(and(eq(planets.galaxyId, w.id), eq(planets.sectorNumber, 2)));
    await db.update(ports).set({ capturedByPlayerId: a.playerId }).where(and(eq(ports.galaxyId, w.id), eq(ports.sectorNumber, 1)));
    const page = await a.caller.nav.chart({});
    const two = page.sectors.find((s) => s.number === 2)!;
    expect(two).toMatchObject({ visited: true, visitCount: 1, favorite: true, favoriteTag: "base", hasNote: true, ownedPlanets: 1, corpPlanets: 0, portsHeld: 0, name: "Vega's Folly", detail: "full" });
    expect(two.lastVisitedAt).not.toBeNull();
    const one = page.sectors.find((s) => s.number === 1)!;
    expect(one).toMatchObject({ portsHeld: 1, favorite: false, hasNote: false, visitCount: 1 });
    // Order: most recently changed first, sector asc on ties.
    expect(page.sectors.map((s) => s.number)[0]).toBe(2);
  });

  it("masking property: over random visit sets, a sector without a row for THIS captain is never returned, placed, named or linked", async () => {
    const w = await gridWorld(60);
    const next = rng(557);
    const spy = await enroll(w.id, 5); // a second captain whose rows must never leak
    await spy.caller.nav.scanner();
    await db.insert(sectorVisits).values(Array.from({ length: 30 }, (_, i) => ({ playerId: spy.playerId, sectorNumber: 30 + i })).filter((v) => v.sectorNumber < 60)).onConflictDoNothing();

    for (let trial = 0; trial < 8; trial++) {
      const a = await enroll(w.id, trial % 2 === 0 ? 0 : 2);
      const visited = new Set<number>([0]);
      const charted = new Map<number, "ghost" | "empty" | "poi" | "full">();
      for (let n = 1; n < w.count; n++) {
        const roll = next();
        if (roll < 0.25) visited.add(n);
        else if (roll < 0.35) charted.set(n, "ghost");
        else if (roll < 0.45) charted.set(n, "empty");
        else if (roll < 0.5) charted.set(n, "full");
      }
      await db
        .insert(sectorVisits)
        .values([...visited].map((sectorNumber) => ({ playerId: a.playerId, sectorNumber })))
        .onConflictDoNothing();
      await db.transaction((tx) =>
        writeChartSightings(
          tx,
          a.playerId,
          [...charted].map(([sectorNumber, detail]) => ({
            sectorNumber,
            detail,
            seenAt: new Date().toISOString(),
            ...(detail === "ghost" ? {} : { region: "middle", gridX: sectorNumber % 8, gridY: Math.floor(sectorNumber / 8), links: [sectorNumber + 1, sectorNumber - 1, 59, 7] }),
          }))
        )
      );
      const pages: ChartSector[] = [];
      let cursor: string | undefined;
      do {
        const page = await a.caller.nav.chart(cursor ? { cursor } : {});
        pages.push(...page.sectors);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      // The sweep may have added rows: the known set is read AFTER the call.
      const known = await knownSet(a.playerId);
      expect(pages.length).toBe(known.size);
      for (const s of pages) {
        expect(known.has(s.number), `sector ${s.number} returned without a row (trial ${trial})`).toBe(true);
        for (const l of s.links) expect(known.has(l), `link ${s.number}→${l} names an unknown sector (trial ${trial})`).toBe(true);
        expect(s.links).not.toContain(s.number);
        if (s.detail === "ghost" && !s.visited) {
          expect(s).toMatchObject({ gridX: null, gridY: null, region: null, territory: null, links: [], poi: null, live: null, name: null });
        }
        if (s.visited) expect(s.gridX).not.toBeNull();
        if (!s.visited && s.detail !== "scan") expect(s.name).toBeNull();
        if (!s.visited) expect(s).toMatchObject({ visitCount: 0, lastVisitedAt: null, favorite: false, hasNote: false });
      }
      // Nothing of the spy's chart leaks: sectors only the spy knows are absent.
      const spyOnly = [...(await knownSet(spy.playerId))].filter((n) => !known.has(n));
      for (const n of spyOnly) expect(pages.some((s) => s.number === n)).toBe(false);
    }
  });

  it("paging: every known row exactly once across pages, deterministic order, pinned asOf; `since` returns only what changed", async () => {
    const total = 4_500;
    const w = await gridWorld(total, 64, "chart-page");
    const a = await enroll(w.id);
    const t0 = Date.now() - 86_400_000;
    await insertChunked(
      Array.from({ length: total - 1 }, (_, i) => ({
        playerId: a.playerId,
        sectorNumber: i + 1,
        detail: "empty",
        // Many ties on seen_at (same second) so the sector tie-break is exercised.
        seenAt: new Date(t0 + Math.floor(i / 7) * 1000),
        // Rows charted back then (#589: the revision stamp defaults to the INSERT time).
        updatedAt: new Date(t0 + Math.floor(i / 7) * 1000),
        region: "middle",
        gridX: (i + 1) % 64,
        gridY: Math.floor((i + 1) / 64),
      })),
      (chunk) => db.insert(sectorChart).values(chunk)
    );
    await insertChunked(
      Array.from({ length: 1_000 }, (_, i) => ({ playerId: a.playerId, sectorNumber: i * 4 + 1, lastVisitedAt: new Date(t0 + i * 500) })),
      (chunk) => db.insert(sectorVisits).values(chunk).onConflictDoNothing()
    );

    const seen = new Map<number, number>();
    const asOfs = new Set<string>();
    let cursor: string | undefined;
    let pageNo = 0;
    let prevKey: { at: number; n: number } | null = null;
    do {
      const page = await a.caller.nav.chart(cursor ? { cursor } : {});
      pageNo++;
      asOfs.add(page.asOf);
      if (pageNo === 1) expect(page.sweep).toBeDefined();
      else expect(page.sweep).toBeUndefined();
      expect(page.sectors.length).toBeLessThanOrEqual(CHART_PAGE_SIZE);
      for (const s of page.sectors) {
        seen.set(s.number, (seen.get(s.number) ?? 0) + 1);
        const at = Math.max(Date.parse(s.seenAt ?? "0"), Date.parse(s.lastVisitedAt ?? "0"));
        if (prevKey) expect(at < prevKey.at || (at === prevKey.at && s.number > prevKey.n), `order broke at ${s.number} (page ${pageNo})`).toBe(true);
        prevKey = { at, n: s.number };
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(pageNo).toBe(3);
    expect(asOfs.size).toBe(1);
    const known = await knownSet(a.playerId);
    expect(seen.size).toBe(known.size);
    for (const [n, count] of seen) expect(count, `sector ${n} repeated`).toBe(1);
    for (const n of known) expect(seen.has(n), `sector ${n} missing`).toBe(true);

    // Diff: touch one row after asOf → the next `since` page carries exactly it (plus anything the live sweep resolved, which is nothing at StarNav 0).
    const [asOf] = [...asOfs];
    await new Promise((r) => setTimeout(r, 5));
    await db.update(sectorChart).set({ seenAt: new Date() }).where(and(eq(sectorChart.playerId, a.playerId), eq(sectorChart.sectorNumber, 4_242)));
    const diff = await a.caller.nav.chart({ since: asOf });
    expect(diff.sectors.map((s) => s.number)).toEqual([4_242]);
    expect(diff.nextCursor).toBeNull();
    expect(diff.sweep).toBeDefined();
  });

  it("§8 payload: a 16k-sector chart (with leg-5 price memory) pages at CHART_PAGE_SIZE rows under 1 MB", async () => {
    const pricedPorts = (count: number, at: Date) =>
      Object.fromEntries(
        Array.from({ length: count }, () => {
          const stamp = new Date(at.getTime() + Math.floor(next() * 86_400_000)).toISOString();
          return [
            randomUUID(),
            {
              fuel: { buy: 100 + Math.floor(next() * 90), sell: 70 + Math.floor(next() * 60), at: stamp },
              organics: { buy: next() < 0.3 ? null : 60 + Math.floor(next() * 200), sell: 40 + Math.floor(next() * 150), at: stamp },
              equipment: { buy: 300 + Math.floor(next() * 600), sell: 250 + Math.floor(next() * 500), at: stamp },
            },
          ];
        })
      );
    const total = 16_000;
    const w = await gridWorld(total, 128, "chart-16k");
    const a = await enroll(w.id, 3);
    const next = rng(16_000);
    const at = Date.now() - 30 * 86_400_000;
    const regions = ["fed_core", "fed_space", "inner", "middle", "outer", "rim"];
    await insertChunked(
      Array.from({ length: total - 1 }, (_, i) => {
        const n = i + 1;
        const r = next();
        const detail = r < 0.05 ? "ghost" : r < 0.45 ? "empty" : r < 0.75 ? "poi" : r < 0.95 ? "full" : "scan";
        const seenAt = new Date(at + Math.floor(next() * 30 * 86_400_000));
        const ghost = detail === "ghost";
        return {
          playerId: a.playerId,
          sectorNumber: n,
          detail,
          seenAt,
          region: ghost ? null : regions[n % regions.length]!,
          territory: ghost ? null : n % 3 === 0 ? "federation" : n % 7 === 0 ? "pirate" : "unincorporated",
          gridX: ghost ? null : n % 128,
          gridY: ghost ? null : Math.floor(n / 128),
          links: ghost ? [] : [n - 1, n + 1, n + 128, n - 128].filter((l) => l > 0 && l < total),
          poi: ghost || detail === "empty" ? null : { ports: n % 5 === 0 ? 1 : 0, tradingPosts: 0, planets: n % 4 === 0 ? 1 : 0, landmarks: n % 23 === 0 ? 1 : 0 },
          live: detail === "full" || detail === "scan" ? { players: Math.floor(next() * 3), npcs: Math.floor(next() * 2), hostileNpcs: 0, seenAt: seenAt.toISOString() } : null,
          hazards: n % 11 === 0 ? ["asteroid_field"] : [],
          deployables: detail === "scan" && n % 3 === 0 ? [{ kind: "mine", quantity: 12 }] : [],
          // Leg 5 price memory, pessimistic: a priced port on 1 in 4 known
          // sectors (generator density is 0.15 and only quoted / Exchange-
          // refreshed ports are remembered), a second port on 1 in 20, real
          // uuid port ids, all three catalog commodities, ms-precision stamps.
          prices: detail !== "ghost" && n % 4 === 0 ? pricedPorts(n % 20 === 0 ? 2 : 1, seenAt) : null,
          pricesAt: detail !== "ghost" && n % 4 === 0 ? seenAt : null,
        };
      }),
      (chunk) => db.insert(sectorChart).values(chunk)
    );
    await insertChunked(
      Array.from({ length: Math.floor(total * 0.7) }, (_, i) => ({
        playerId: a.playerId,
        sectorNumber: Math.floor(i / 0.7),
        lastVisitedAt: new Date(at + i * 1000),
        visitCount: 1 + (i % 9),
        favorite: i % 40 === 0,
        favoriteTag: i % 40 === 0 ? "trade" : null,
        note: i % 25 === 0 ? "a short note" : null,
      })).filter((v, i, arr) => v.sectorNumber < total && arr.findIndex((x) => x.sectorNumber === v.sectorNumber) === i),
      (chunk) => db.insert(sectorVisits).values(chunk).onConflictDoNothing()
    );

    const sizes: number[] = [];
    let cursor: string | undefined;
    let rows = 0;
    const started = Date.now();
    do {
      const page = await a.caller.nav.chart(cursor ? { cursor } : {});
      sizes.push(Buffer.byteLength(JSON.stringify(page), "utf8"));
      rows += page.sectors.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const elapsed = Date.now() - started;
    const known = await knownSet(a.playerId);
    expect(rows).toBe(known.size);
    expect(sizes.length).toBe(Math.ceil(known.size / CHART_PAGE_SIZE));
    const max = Math.max(...sizes);
    console.info(
      `[chart payload] ${known.size} known sectors → ${sizes.length} pages; bytes/page min ${Math.min(...sizes)} max ${max} avg ${Math.round(sizes.reduce((s, b) => s + b, 0) / sizes.length)}; ${Math.round(max / CHART_PAGE_SIZE)} B/row at the max page; ${elapsed} ms for the full load`
    );
    expect(max).toBeLessThan(1_000_000);
  }, 120_000);
});

describe("navExtras.setNote soft limit (§8)", () => {
  it("allows 60 saves per 10 minutes, refuses the 61st with CONFLICT + retryAfterSeconds, and logs nothing for the refusal", async () => {
    const w = await gridWorld(24);
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    for (let i = 0; i < NOTE_SAVE_LIMIT.maxPerWindow; i++) {
      await a.caller.navExtras.setNote({ sectorNumber: 1, note: `save ${i}` });
    }
    const refused = await a.caller.navExtras.setNote({ sectorNumber: 1, note: "one too many" }).then(
      () => null,
      (err: { code: string; cause?: { gameCode?: string; details?: { retryAfterSeconds?: number } } }) => err
    );
    expect(refused?.code).toBe("CONFLICT");
    expect(refused?.cause?.gameCode).toBe("NOTE_RATE_LIMITED");
    expect(refused?.cause?.details?.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused?.cause?.details?.retryAfterSeconds).toBeLessThanOrEqual(NOTE_SAVE_LIMIT.windowMs / 1000);
    // The note itself did not change, and the refusal left no game_log row.
    const [visit] = await db.select({ note: sectorVisits.note }).from(sectorVisits).where(and(eq(sectorVisits.playerId, a.playerId), eq(sectorVisits.sectorNumber, 1)));
    expect(visit?.note).toBe(`save ${NOTE_SAVE_LIMIT.maxPerWindow - 1}`);
    const [logged] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(gameLog)
      .where(and(eq(gameLog.userId, a.uid), eq(gameLog.action, "navExtras.setNote")));
    expect(logged?.n).toBe(NOTE_SAVE_LIMIT.maxPerWindow);

    // Once the oldest save ages out of the window, saving resumes.
    await db.execute(
      sql`update game_log set at = at - interval '11 minutes' where user_id = ${a.uid} and action = 'navExtras.setNote' and id = (select min(id) from game_log where user_id = ${a.uid} and action = 'navExtras.setNote')`
    );
    await expect(a.caller.navExtras.setNote({ sectorNumber: 1, note: "back on the air" })).resolves.toEqual({ saved: true });
  });
});

describe("STARNAV telemetry (spec §7)", () => {
  it("nav.chartEvent succeeds and leaves exactly one structural game_log row per call", async () => {
    const world = await gridWorld(16, 4, "chart-tele");
    const { uid, caller } = await enroll(world.id);
    expect(await caller.nav.chartEvent({ event: "open", mode: "full" })).toEqual({ ok: true });
    expect(await caller.nav.chartEvent({ event: "layer", layer: "hazards", on: false })).toEqual({ ok: true });
    const rows = await db
      .select({ action: gameLog.action, details: gameLog.details })
      .from(gameLog)
      .where(and(eq(gameLog.userId, uid), eq(gameLog.action, "nav.chartEvent")))
      .orderBy(gameLog.id);
    expect(rows.map((r) => r.details)).toEqual([
      { event: "open", mode: "full" },
      { event: "layer", layer: "hazards", on: false },
    ]);
  });

  it("rejects an unknown layer or event (input is the contract enum)", async () => {
    const world = await gridWorld(16, 4, "chart-tele");
    const { caller } = await enroll(world.id);
    await expect(caller.nav.chartEvent({ event: "layer", layer: "nope", on: true } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.nav.chartEvent({ event: "zoom" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("chart backfill (leg 4)", () => {
  it("fills pre-chart visits at poi from static contents, is idempotent, and never downgrades", async () => {
    const { backfillChartFromVisits } = await import("../repos/chartBackfill.js");
    const world = await gridWorld(16, 4, "chart-backfill");
    const { playerId } = await enroll(world.id);
    // Simulate pre-0083 history: visits with no chart rows.
    await db.delete(sectorChart).where(eq(sectorChart.playerId, playerId));
    const visitedAt = new Date("2026-09-01T12:00:00Z");
    await db
      .insert(sectorVisits)
      .values([5, 6, 9].map((n) => ({ playerId, sectorNumber: n, firstVisitedAt: visitedAt, lastVisitedAt: visitedAt })))
      .onConflictDoNothing();
    // One sector already charted richer (full) — must survive untouched.
    await db.insert(sectorChart).values({ playerId, sectorNumber: 9, detail: "full", seenAt: new Date(), links: [], hazards: [], deployables: [] });

    const dry = await backfillChartFromVisits(db, { galaxyId: world.id, dryRun: true });
    expect(dry.written).toBeGreaterThanOrEqual(2);
    expect((await chartRow(playerId, 5)) ?? null).toBeNull();

    const first = await backfillChartFromVisits(db, { galaxyId: world.id });
    expect(first.written).toBe(dry.written);
    const r5 = await chartRow(playerId, 5);
    expect(r5?.detail).toBe("poi");
    expect(r5?.seenAt.toISOString()).toBe(visitedAt.toISOString());
    expect(r5?.poi).toBeTruthy();
    expect((await chartRow(playerId, 9))?.detail).toBe("full");

    const again = await backfillChartFromVisits(db, { galaxyId: world.id });
    expect(again.written).toBe(0);
  });
});
