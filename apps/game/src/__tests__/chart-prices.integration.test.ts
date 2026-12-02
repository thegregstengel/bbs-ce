/**
 * STARNAV 2002 chart — E11 legs 5 + 6, server halves (starnav-spec v1.0 §3.2
 * `prices`, §4 L3, §9 Q1 / Q4 / Q5) over the real router + real Postgres.
 *
 *   leg 5 — price memory: trade.port (quote sheet), trade.quote (lot quote),
 *           trade.buy / trade.sell write EXACTLY what the captain was shown
 *           into their own chart; the Merchant Exchange Price Board refreshes
 *           every port it shows in one batched write; `since` diffs see it
 *   leg 6 — targeted intel: buyIntel({ sector }) reveals exactly one sector
 *           at the same price, refuses visited (ALREADY_CHARTED) / unknown
 *           (NOT_FOUND); no input = the five-nearest path, unchanged
 *
 * Worlds are random-suffixed; every write is player/galaxy-scoped. Config the
 * trade path reads is pinned at GALAXY scope (the shared local dev DB carries
 * test-polluted global smuggling rows that fail the §7.1 validator).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorChart,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { createCallerFactory, INTEL_ALREADY_CHARTED_GAME_CODE } from "@bbs/contracts";
import { DEFAULT_CONTRABAND_CATALOG, DEFAULT_MARKET_CATALOG, DEFAULT_SMUGGLING_CONFIG, initialPortStock } from "@bbs/domain";
import { appRouter } from "../router.js";
import { writeChartSightings } from "../repos/chart.js";
import { INTEL, PRICE_BOARD } from "../repos/portServices.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

type PortRow = typeof ports.$inferSelect;

/**
 * A 12-sector line (n ↔ grid n,0). Sector 0: agri (trading) + pirate (tavern
 * = intel). Planet at 4. Extra ports added per test with `mkPort`.
 */
async function priceWorld() {
  const id = `chart-px-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 12, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    Array.from({ length: 12 }, (_, n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const, territory: "unincorporated" as const }))
  );
  await db.insert(gameConfig).values([
    { scope: `galaxy:${id}`, key: "contraband", value: DEFAULT_CONTRABAND_CATALOG, updatedBy: "chart-px-tests" },
    { scope: `galaxy:${id}`, key: "smuggling_config", value: DEFAULT_SMUGGLING_CONFIG, updatedBy: "chart-px-tests" },
  ]);
  const mkPort = async (archetypeKey: string, sector: number): Promise<PortRow> => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: `${archetypeKey}-${sector}-${randomUUID().slice(0, 4)}`, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  const agri = await mkPort("agri", 0);
  const pirate = await mkPort("pirate", 0);
  await db.insert(planets).values({ galaxyId: id, sectorNumber: 4, name: "Intel World", planetType: "terran" });
  return { id, agri, pirate, mkPort };
}

async function enroll(galaxyId: string) {
  const uid = `chart-px-uid-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Px ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 100_000, turns: 250 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function chartRow(playerId: string, sectorNumber: number) {
  const [row] = await db
    .select()
    .from(sectorChart)
    .where(and(eq(sectorChart.playerId, playerId), eq(sectorChart.sectorNumber, sectorNumber)));
  return row ?? null;
}

type Memory = Record<string, Record<string, { buy: number | null; sell: number | null; at: string }>>;
const pricesOf = async (playerId: string, sectorNumber: number): Promise<Memory> =>
  ((await chartRow(playerId, sectorNumber))?.prices ?? {}) as Memory;

async function credits(playerId: string): Promise<number> {
  const [p] = await db.select({ credits: players.credits, xp: players.xp }).from(players).where(eq(players.id, playerId));
  return p!.credits;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "chart-px-tests");
  await seedShipCatalog(db, "chart-px-tests");
  await seedProgressionConfig(db, "chart-px-tests");
});

describe("leg 5 — price memory from the quote paths", () => {
  it("trade.port stores the sheet exactly as shown (sells:false → buy null), at `empty`, with the sector's static facts", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    expect(await chartRow(a.playerId, 0)).toBeNull(); // spawn: visit only, no chart row yet

    const sheet = await a.caller.trade.port({ portId: w.agri.id });
    const row = await chartRow(a.playerId, 0);
    expect(row).toMatchObject({ detail: "empty", region: "middle", territory: "unincorporated", gridX: 0, gridY: 0 });
    expect(row!.pricesAt).not.toBeNull();
    const memory = row!.prices as Memory;
    expect(Object.keys(memory)).toEqual([w.agri.id]); // only the port that was quoted
    for (const c of sheet.commodities) {
      expect(memory[w.agri.id]![c.commodity]).toEqual({
        buy: c.sells ? c.buyPrice : null,
        sell: c.sellPrice,
        at: row!.pricesAt!.toISOString(),
      });
    }
    // Another captain's chart is untouched (memory, not a feed).
    const b = await enroll(w.id);
    expect(await chartRow(b.playerId, 0)).toBeNull();
  });

  it("a price write never raises resolution or moves seenAt on a richer row", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    const T = "2026-10-20T08:00:00.000Z";
    await db.transaction((tx) =>
      writeChartSightings(tx, a.playerId, [
        { sectorNumber: 0, detail: "full", seenAt: T, region: "middle", poi: { ports: 2, tradingPosts: 0, planets: 0, landmarks: 0 } },
      ])
    );
    await a.caller.trade.port({ portId: w.pirate.id });
    const row = await chartRow(a.playerId, 0);
    expect(row).toMatchObject({ detail: "full", poi: { ports: 2, tradingPosts: 0, planets: 0, landmarks: 0 } });
    expect(row!.seenAt.toISOString()).toBe(T);
    expect(Object.keys(row!.prices as Memory)).toEqual([w.pirate.id]);
  });

  it("trade.quote stores the one side it showed; the other side is kept", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    const sheet = await a.caller.trade.port({ portId: w.agri.id });
    const organics = sheet.commodities.find((c) => c.commodity === "organics")!;
    expect(organics.sells).toBe(true);

    const buyQuote = await a.caller.trade.quote({ portId: w.agri.id, commodity: "organics", side: "buy", units: 500 });
    let memory = await pricesOf(a.playerId, 0);
    expect(memory[w.agri.id]!.organics).toMatchObject({ buy: buyQuote.unitPrice, sell: organics.sellPrice });

    const sellQuote = await a.caller.trade.quote({ portId: w.agri.id, commodity: "organics", side: "sell", units: 500 });
    memory = await pricesOf(a.playerId, 0);
    expect(memory[w.agri.id]!.organics).toMatchObject({ buy: buyQuote.unitPrice, sell: sellQuote.unitPrice });
    // Untouched commodities keep the sheet.
    const fuel = sheet.commodities.find((c) => c.commodity === "fuel")!;
    expect(memory[w.agri.id]!.fuel).toMatchObject({ buy: fuel.sells ? fuel.buyPrice : null, sell: fuel.sellPrice });
  });

  it("trade.buy / trade.sell store the price actually paid on that side", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    const bought = await a.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 20 });
    let memory = await pricesOf(a.playerId, 0);
    expect(memory[w.agri.id]!.organics!.buy).toBe(bought.totals.unitPrice);
    expect(memory[w.agri.id]!.organics!.sell).toBeNull(); // never shown a sell price for it yet

    const sold = await a.caller.trade.sell({ portId: w.agri.id, commodity: "organics", units: 10 });
    memory = await pricesOf(a.playerId, 0);
    expect(memory[w.agri.id]!.organics).toMatchObject({ buy: bought.totals.unitPrice, sell: sold.totals.unitPrice });
  });

  it("nav.chart `since` diffs pick up a price write on a row the client already holds", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    await a.caller.trade.port({ portId: w.agri.id });
    const first = await a.caller.nav.chart({});
    expect(first.sectors.find((s) => s.number === 0)?.prices?.[w.agri.id]).toBeDefined();

    await new Promise((r) => setTimeout(r, 15));
    await a.caller.trade.quote({ portId: w.agri.id, commodity: "organics", side: "buy", units: 1 });
    const diff = await a.caller.nav.chart({ since: first.asOf });
    const zero = diff.sectors.find((s) => s.number === 0);
    expect(zero, "the refreshed row rides the diff").toBeDefined();
    expect(Date.parse(zero!.prices![w.agri.id]!.organics!.at)).toBeGreaterThan(Date.parse(first.asOf));
  });
});

describe("leg 5 — the Merchant Exchange refreshes the chart (§9 Q4)", () => {
  it("one Price Board call writes every port it shows into the captain's chart; response unchanged", async () => {
    const w = await priceWorld();
    const extra = [await w.mkPort("federation", 2), await w.mkPort("mining", 3), await w.mkPort("tech", 3), await w.mkPort("depot", 7)];
    const exchange = await w.mkPort("merchant_exchange", 9);
    const a = await enroll(w.id);
    for (const n of [2, 3, 7, 9]) await db.insert(sectorVisits).values({ playerId: a.playerId, sectorNumber: n }).onConflictDoNothing();
    // A never-visited port in sector 5: the board never shows it, the chart never learns it.
    const hidden = await w.mkPort("standard", 5);
    // Sector 7 already holds a richer row: the refresh must not touch its resolution.
    const T = "2026-10-20T08:00:00.000Z";
    await db.transaction((tx) => writeChartSightings(tx, a.playerId, [{ sectorNumber: 7, detail: "scan", seenAt: T, region: "middle" }]));
    await db.update(players).set({ sectorNumber: 9 }).where(eq(players.id, a.playerId));

    const board = await a.caller.portServices.priceBoard();
    expect(Object.keys(board).sort()).toEqual(["maxPorts", "ports", "truncated", "visiblePorts"]);
    expect(board.maxPorts).toBe(PRICE_BOARD.maxPorts);
    const shown = new Set(board.ports.map((p) => p.portId));
    for (const p of [w.agri, w.pirate, ...extra, exchange]) expect(shown.has(p.id), p.name).toBe(true);
    expect(shown.has(hidden.id)).toBe(false);
    expect(board.ports.length).toBe(7);

    for (const p of board.ports) {
      const memory = await pricesOf(a.playerId, p.sectorNumber);
      for (const c of p.commodities) {
        expect(memory[p.portId]?.[c.commodity], `${p.name}/${c.commodity}`).toMatchObject({ buy: c.sells ? c.buyPrice : null, sell: c.sellPrice });
      }
    }
    expect(await chartRow(a.playerId, 5)).toBeNull();
    const seven = await chartRow(a.playerId, 7);
    expect(seven).toMatchObject({ detail: "scan" });
    expect(seven!.seenAt.toISOString()).toBe(T);
    // Two ports in sector 3 land in ONE row, keyed per port.
    expect(Object.keys(await pricesOf(a.playerId, 3)).sort()).toEqual([extra[1]!.id, extra[2]!.id].sort());
  });
});

describe("leg 6 — targeted intel (§9 Q1, Buy the visit)", () => {
  it("reveals exactly the named sector at the same price, marks it visited, charts it at `poi`, no XP", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    const [before] = await db.select().from(players).where(eq(players.id, a.playerId));

    const intel = await a.caller.portServices.buyIntel({ sector: 4 });
    expect(intel.revealed).toEqual([
      { number: 4, region: "middle", territory: "unincorporated", sectorName: null, hasPort: false, hasPlanet: true, pois: [{ type: "planet", name: "Intel World" }] },
    ]);
    expect(intel.player.credits).toBe(before!.credits - INTEL.cost);
    expect(await credits(a.playerId)).toBe(before!.credits - INTEL.cost); // charged once
    const [after] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(after!.xp).toBe(before!.xp);
    const visits = await db.select({ n: sectorVisits.sectorNumber }).from(sectorVisits).where(eq(sectorVisits.playerId, a.playerId));
    expect(visits.map((v) => v.n).sort((x, y) => x - y)).toEqual([0, 4]); // only the bought one joined the spawn
    expect(await chartRow(a.playerId, 4)).toMatchObject({ detail: "poi", gridX: 4, poi: { ports: 0, planets: 1, landmarks: 0 } });
    // Nothing else got charted by the purchase.
    for (const n of [1, 2, 3, 5]) expect(await chartRow(a.playerId, n)).toBeNull();
  });

  it("refuses a visited sector (CONFLICT + ALREADY_CHARTED) and an unknown one (NOT_FOUND) without charging", async () => {
    const w = await priceWorld();
    const a = await enroll(w.id);
    await a.caller.portServices.buyIntel({ sector: 6 });
    const wallet = await credits(a.playerId);

    for (const sector of [6, 0]) {
      await expect(a.caller.portServices.buyIntel({ sector })).rejects.toMatchObject({
        code: "CONFLICT",
        cause: { gameCode: INTEL_ALREADY_CHARTED_GAME_CODE },
      });
    }
    await expect(a.caller.portServices.buyIntel({ sector: 999 })).rejects.toMatchObject({ code: "NOT_FOUND", message: "That sector does not exist" });
    expect(await credits(a.playerId)).toBe(wallet);

    // Same eligibility as five-nearest: away from intel, the service gate refuses first.
    await db.update(players).set({ sectorNumber: 11 }).where(eq(players.id, a.playerId));
    await expect(a.caller.portServices.buyIntel({ sector: 8 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("intel"),
    });
    // …and a captain who cannot pay is refused with the same message.
    await db.update(players).set({ sectorNumber: 0, credits: INTEL.cost - 1 }).where(eq(players.id, a.playerId));
    await expect(a.caller.portServices.buyIntel({ sector: 8 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: `Intel costs ${INTEL.cost} credits`,
    });
  });

  it("no input (every 2.x client) and an empty input are the five-nearest path, unchanged", async () => {
    const w = await priceWorld();
    const legacy = await enroll(w.id);
    const empty = await enroll(w.id);
    const a = await legacy.caller.portServices.buyIntel();
    const b = await empty.caller.portServices.buyIntel({});
    expect(Object.keys(a).sort()).toEqual(["player", "revealed"]);
    expect(a.revealed.map((r) => r.number).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
    for (const r of a.revealed) expect(Object.keys(r).sort()).toEqual(["hasPlanet", "hasPort", "number", "pois", "region", "sectorName", "territory"]);
    expect(JSON.stringify(b.revealed)).toBe(JSON.stringify(a.revealed));
    expect(a.player.credits).toBe(100_000 - INTEL.cost);
    expect(b.player.credits).toBe(100_000 - INTEL.cost);
  });
});
