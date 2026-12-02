/**
 * S1.4 generator — plan §2.5 over real Postgres. Determinism, connectivity,
 * ledger, a PLAYABLE generated galaxy, and the M1 acceptance: a content pass
 * applied to an already-generated galaxy.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  landmarks,
  npcs,
  players,
  ports,
  seasons,
  sectorLinks,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, topologyPass, hashSeed, DEFAULT_TOPOLOGY_PARAMS } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { applyPass, generateGalaxy, passLedger } from "../repos/generation.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "gen-tests");
  await seedShipCatalog(db, "gen-tests");
});

describe("pass purity", () => {
  it("same seed ⇒ byte-identical topology; different seed ⇒ different", () => {
    const a = topologyPass(hashSeed("alpha", "topology", "v1"), { ...DEFAULT_TOPOLOGY_PARAMS, sectorCount: 120 });
    const b = topologyPass(hashSeed("alpha", "topology", "v1"), { ...DEFAULT_TOPOLOGY_PARAMS, sectorCount: 120 });
    const c = topologyPass(hashSeed("beta", "topology", "v1"), { ...DEFAULT_TOPOLOGY_PARAMS, sectorCount: 120 });
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toEqual(JSON.stringify(c));
  });
});

describe("generateGalaxy", () => {
  it("produces a connected, regioned, stocked galaxy with a full ledger — deterministically", async () => {
    const id = `gen-${randomUUID().slice(0, 8)}`;
    const result = await generateGalaxy(db, {
      id,
      name: "Genesis",
      seed: "genesis-seed",
      sectorCount: 150,
      market: DEFAULT_MARKET_CATALOG,
    });
    expect(result.passes.map((p) => p.pass)).toEqual([
      "topology", "wormholes", "ports", "planets", "hazards", "named_npcs", "landmarks",
    ]);

    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, id));
    expect(galaxy!.status).toBe("active");

    const sectorRows = await db.select().from(sectors).where(eq(sectors.galaxyId, id));
    expect(sectorRows).toHaveLength(150);
    expect(sectorRows.find((s) => s.number === 0)).toMatchObject({ region: "fed_core", safeZone: true });
    const regions = new Set(sectorRows.map((s) => s.region));
    expect(regions.size).toBeGreaterThanOrEqual(4); // the gradient exists

    // Territory v2: the pirate band is real and contiguous by distance.
    const pirateBand = sectorRows.filter((s) => s.territory === "pirate");
    expect(pirateBand.length).toBeGreaterThan(0);

    const portRows = await db.select().from(ports).where(eq(ports.galaxyId, id));
    expect(portRows.filter((p) => p.archetype === "stardock")).toHaveLength(1);
    expect(portRows.length).toBeGreaterThan(5);

    // The three starports (ports@v2): exactly one of each, territory-correct.
    const haven = portRows.filter((p) => p.archetype === "pirate_haven");
    const exchange = portRows.filter((p) => p.archetype === "merchant_exchange");
    expect(haven).toHaveLength(1);
    expect(exchange).toHaveLength(1);
    const territoryOf = new Map(sectorRows.map((s) => [s.number, s.territory]));
    expect(territoryOf.get(haven[0]!.sectorNumber)).toBe("pirate");
    for (const p of portRows) {
      if (p.archetype === "blackmarket") expect(territoryOf.get(p.sectorNumber)).toBe("pirate");
    }

    const ledger = await passLedger(db, id);
    expect(ledger).toHaveLength(7);
    expect(ledger.every((row) => row.status === "applied")).toBe(true);
    expect(ledger.find((row) => row.pass === "topology")!.version).toBe("v4");
    expect(ledger.find((row) => row.pass === "ports")!.version).toBe("v2");
    expect((ledger[0]!.rowCounts as Record<string, number>).sectors).toBe(150);
    // Topology v3 metadata rides the ledger row counts.
    const topoCounts = ledger.find((row) => row.pass === "topology")!.rowCounts as Record<string, number>;
    expect(topoCounts.federationHighways).toBeGreaterThanOrEqual(2);
    expect(topoCounts.smugglingRoutes).toBeGreaterThanOrEqual(0);

    // Determinism at the DB level: same seed generates the identical map.
    const id2 = `gen-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, { id: id2, name: "Genesis2", seed: "genesis-seed", sectorCount: 150, market: DEFAULT_MARKET_CATALOG });
    const strip = (rows: Array<Record<string, unknown>>) =>
      rows.map(({ galaxyId: _g, id: _i, ...rest }) => rest).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(strip(await db.select().from(sectors).where(eq(sectors.galaxyId, id2)) as never)).toEqual(
      strip(sectorRows as never)
    );
  }, 60_000);

  it("a generated galaxy is immediately playable: join, look around, move", async () => {
    const id = `gen-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, { id, name: "Playable", seed: "play-seed", sectorCount: 80, market: DEFAULT_MARKET_CATALOG });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "gen-test" });

    const caller = callerFor(`gen-uid-${randomUUID().slice(0, 14)}`);
    await caller.player.bootstrap({ displayName: `Gen ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await caller.player.joinSeason({ seasonId: id });

    const view = await caller.nav.sector();
    expect(view.sector.number).toBe(0);
    expect(view.sector.ports.some((p) => p.archetype === "stardock")).toBe(true); // the capital
    expect(view.sector.neighbors.length).toBeGreaterThan(0);

    const move = await caller.nav.move({ fromSector: 0, toSector: view.sector.neighbors[0]!.number });
    expect(move.exploration.firstVisit).toBe(true);
  }, 60_000);
});

describe("world patches (M1 acceptance)", () => {
  it("applies a content pass to an ALREADY-GENERATED galaxy without disturbing existing rows", async () => {
    const id = `gen-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, {
      id,
      name: "Patchable",
      seed: "patch-seed",
      sectorCount: 100,
      market: DEFAULT_MARKET_CATALOG,
      params: { landmarks: { count: 0 } }, // launch without landmarks
    });
    expect(await db.select().from(landmarks).where(eq(landmarks.galaxyId, id))).toHaveLength(0);
    const sectorsBefore = (await db.select().from(sectors).where(eq(sectors.galaxyId, id))).length;
    const npcsBefore = (await db.select().from(npcs).where(eq(npcs.galaxyId, id))).length;

    // The season is LIVE; ops patches landmarks in.
    const patched = await applyPass(db, id, "landmarks", "v1", { count: 3 }, { market: DEFAULT_MARKET_CATALOG }, "sysop");
    expect(patched.rowCounts.landmarks).toBe(3);

    const rows = await db.select().from(landmarks).where(eq(landmarks.galaxyId, id));
    expect(rows).toHaveLength(3);
    expect(rows.every((l) => l.unique && (l.lootBudget ?? 0) > 0)).toBe(true);
    // Nothing else moved.
    expect((await db.select().from(sectors).where(eq(sectors.galaxyId, id))).length).toBe(sectorsBefore);
    expect((await db.select().from(npcs).where(eq(npcs.galaxyId, id))).length).toBe(npcsBefore);

    const ledger = await passLedger(db, id);
    const patchRow = ledger[ledger.length - 1]!;
    expect(patchRow).toMatchObject({ pass: "landmarks", version: "v1", appliedBy: "sysop", status: "applied" });
    expect((patchRow.params as { count: number }).count).toBe(3);
  }, 60_000);

  it("topology_stitch repairs a LIVE galaxy's directional trap and is idempotent (the Lucifer rescue)", async () => {
    const id = `gen-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, { id, name: "Trapped", seed: "stitch-seed", sectorCount: 60, market: DEFAULT_MARKET_CATALOG });

    // Manufacture Lucifer's sector: cut every OUTGOING link from the
    // highest-numbered sector, leaving only inbound edges — exactly the
    // trap shape v3's undirected invariant blessed.
    const sectorRows = await db.select().from(sectors).where(eq(sectors.galaxyId, id));
    const trapSector = Math.max(...sectorRows.map((s) => s.number));
    await db.delete(sectorLinks).where(and(eq(sectorLinks.galaxyId, id), eq(sectorLinks.fromSector, trapSector)));
    const inbound = await db
      .select()
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, id), eq(sectorLinks.toSector, trapSector)));
    expect(inbound.length).toBeGreaterThan(0); // stuck, not orphaned — you can get IN

    // The world patch: finds the trap, stitches a bidirectional way out.
    const patched = await applyPass(db, id, "topology_stitch", "v1", {}, { market: DEFAULT_MARKET_CATALOG }, "sysop");
    expect(patched.rowCounts.trapSectors).toBeGreaterThan(0);
    expect(patched.rowCounts.directionalStitches).toBeGreaterThan(0);
    const escape = await db
      .select()
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, id), eq(sectorLinks.fromSector, trapSector)));
    expect(escape.length).toBeGreaterThan(0);

    // Idempotent: a healthy galaxy adds zero rows (fix passes may rerun).
    const again = await applyPass(db, id, "topology_stitch", "v1", {}, { market: DEFAULT_MARKET_CATALOG }, "sysop");
    expect(again.rowCounts).toMatchObject({ trapSectors: 0, orphanSectors: 0, directionalStitches: 0 });

    const ledger = await passLedger(db, id);
    expect(ledger.filter((r) => r.pass === "topology_stitch")).toHaveLength(2);
  }, 60_000);
});

describe("the price board (walkthrough items 12/21)", () => {
  it("is gated to the Merchant Exchange and quotes every VISITED port, nearest-first", async () => {
    const id = `gen-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, { id, name: "Board", seed: "board-seed", sectorCount: 120, market: DEFAULT_MARKET_CATALOG });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "gen-test" });

    const caller = callerFor(`gen-uid-${randomUUID().slice(0, 14)}`);
    await caller.player.bootstrap({ displayName: `Brd ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    const joined = await caller.player.joinSeason({ seasonId: id });

    // Not at the Exchange (sector 0 = stardock, no priceboard service) → gated.
    await expect(caller.portServices.priceBoard()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Fly the player to the Exchange (test teleport) and chart a few port sectors.
    const [exchange] = await db
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, id), eq(ports.archetype, "merchant_exchange")));
    const portRows = await db.select().from(ports).where(eq(ports.galaxyId, id));
    const [player] = await db.select().from(players).where(eq(players.id, joined.player.id));
    await db.update(players).set({ sectorNumber: exchange!.sectorNumber }).where(eq(players.id, player!.id));
    const chartedSectors = [...new Set([0, exchange!.sectorNumber, ...portRows.slice(0, 5).map((p) => p.sectorNumber)])];
    await db
      .insert(sectorVisits)
      .values(chartedSectors.map((sectorNumber) => ({ playerId: player!.id, sectorNumber })))
      .onConflictDoNothing();

    const board = await caller.portServices.priceBoard();
    const chartedPortCount = portRows.filter((p) => chartedSectors.includes(p.sectorNumber)).length;
    expect(board.ports.length).toBe(chartedPortCount);
    expect(board.visiblePorts).toBe(chartedPortCount);
    expect(board.truncated).toBe(false);
    expect(board.maxPorts).toBe(200);

    // Nearest-first (the Exchange itself is distance 0) and priced through the
    // one domain path: at baseline stock, buy quotes sit at the anchor.
    expect(board.ports[0]!.portId).toBe(exchange!.id);
    expect(board.ports.map((p) => p.distance)).toEqual([...board.ports.map((p) => p.distance)].sort((a, b) => a - b));
    const stardockQuote = board.ports.find((p) => p.archetype === "stardock")!;
    const fuel = stardockQuote.commodities.find((c) => c.commodity === "fuel")!;
    expect(fuel.sells).toBe(true);
    expect(fuel.buyPrice).toBe(125); // stardock anchor at baseline stock
    expect(fuel.stock).toBeGreaterThan(0);
    for (const p of board.ports) {
      expect(chartedSectors).toContain(p.sectorNumber);
      expect(p.commodities.length).toBeGreaterThan(0);
    }

    // Unvisited ports never leak onto the board.
    const unvisited = portRows.filter((p) => !chartedSectors.includes(p.sectorNumber));
    for (const p of unvisited) expect(board.ports.some((b) => b.portId === p.id)).toBe(false);

    // Zero cost, zero turns — reading the board charges nothing.
    const [after] = await db.select().from(players).where(eq(players.id, player!.id));
    expect(after!.credits).toBe(player!.credits);
    expect(after!.turns).toBe(player!.turns);
  }, 60_000);

  it("the Exchange shipyard stocks trading+balanced hulls of BOTH factions; the Haven stocks the pirate spine", async () => {
    const id = `gen-${randomUUID().slice(0, 8)}`;
    await generateGalaxy(db, { id, name: "Yards", seed: "yard-seed", sectorCount: 120, market: DEFAULT_MARKET_CATALOG });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "gen-test" });

    const caller = callerFor(`gen-uid-${randomUUID().slice(0, 14)}`);
    await caller.player.bootstrap({ displayName: `Yrd ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    const joined = await caller.player.joinSeason({ seasonId: id });

    const [exchange] = await db
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, id), eq(ports.archetype, "merchant_exchange")));
    await db.update(players).set({ sectorNumber: exchange!.sectorNumber }).where(eq(players.id, joined.player.id));
    const yard = await caller.ship.shipyard();
    expect(yard.port.faction).toBe("Neutral");
    // Factions §6 (item 21): the Exchange SELLS the neutral spine only; the
    // 6 epic teaser rows (unbuyable) close every browser list.
    const forSale = yard.hulls.filter((h) => !h.epic);
    expect(yard.hulls).toHaveLength(27); // neutral spine T1–T7 (W3 #379) + 6 epics
    expect(forSale).toHaveLength(21);
    expect(forSale.every((h) => h.faction === null)).toBe(true);
    expect(forSale.every((h) => ["trading", "war", "balanced"].includes(h.role))).toBe(true);

    const [haven] = await db
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, id), eq(ports.archetype, "pirate_haven")));
    await db.update(players).set({ sectorNumber: haven!.sectorNumber }).where(eq(players.id, joined.player.id));
    const havenYard = await caller.ship.shipyard();
    expect(havenYard.port.faction).toBe("Pirate");
    // Factions §6: pirate line + the neutral spine (+ the epic teasers).
    const havenSale = havenYard.hulls.filter((h) => !h.epic);
    expect(havenSale).toHaveLength(42);
    expect(havenSale.some((h) => h.faction === "Federation")).toBe(false);
    expect(havenSale.filter((h) => h.faction === "Pirate")).toHaveLength(21);
  }, 60_000);
});
