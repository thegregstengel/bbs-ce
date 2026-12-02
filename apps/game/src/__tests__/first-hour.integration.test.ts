/**
 * The first hour (#345 / #427) over real Postgres: the Captain's Log
 * (progression.nextUnlocks), the guided trade run (trade.routeHint) and the
 * profit it promises, the profitableSells counter, and the console's
 * first-session funnel (admin.telemetry.firstSession).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  gameLog,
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
  xpDaily,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_PROGRESSION_CONFIG, initialPortStock, xpForLevel } from "@bbs/domain";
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

async function buildPort(galaxyId: string, sectorNumber: number, archetypeKey: string) {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber, name: `${archetype.name} ${sectorNumber}`, archetype: archetypeKey })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

/** 0 ↔ 1 ↔ 2: agri at 0 (cheap organics), federation at 1 (pays well for them). */
async function world() {
  const id = `fh-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "fed_core" as const, territory: "federation" as const }))
  );
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
    { galaxyId: id, fromSector: 1, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 1 },
  ]);
  const agri = await buildPort(id, 0, "agri");
  const fed = await buildPort(id, 1, "federation");
  return { id, agri, fed };
}

/** Mark sectors visited for a captain (#502: the hint only walks charted space). */
async function chart(playerId: string, sectorNumbers: number[]) {
  await db
    .insert(sectorVisits)
    .values(sectorNumbers.map((sectorNumber) => ({ playerId, sectorNumber })))
    .onConflictDoNothing();
}

async function enroll(galaxyId: string) {
  const uid = `fh-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Fh ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "fh-tests");
  await seedShipCatalog(db, "fh-tests");
  await seedProgressionConfig(db, "fh-tests");
});

describe("progression.nextUnlocks (Captain's Log)", () => {
  it("a brand-new captain: level 1, the season's next three gates, the reference pace", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const log = await a.caller.progression.nextUnlocks();

    expect(log.level).toBe(1);
    expect(log.levelXp).toBe(0);
    expect(log.nextLevelXp).toBe(xpForLevel(2, DEFAULT_PROGRESSION_CONFIG.curve));
    expect(log.pace).toEqual({ xpPerDay: DEFAULT_PROGRESSION_CONFIG.referenceXpPerDay, source: "reference", daysMeasured: 0 });
    expect(log.ladder).toHaveLength(DEFAULT_PROGRESSION_CONFIG.gates.length);
    expect(log.next).toHaveLength(3);
    // The gate table's own lowest levels — read from config, not restated here.
    const lowest = [...DEFAULT_PROGRESSION_CONFIG.gates].sort((x, y) => x.minLevel - y.minLevel).slice(0, 3);
    expect(log.next.map((s) => s.minLevel)).toEqual(lowest.map((g) => g.minLevel));
    expect(log.next[0]!.xpToGo).toBe(xpForLevel(lowest[0]!.minLevel, DEFAULT_PROGRESSION_CONFIG.curve));
    expect(log.next[0]!.title.length).toBeGreaterThan(0);
  });

  it("a captain with history gets their own pace from xp_daily", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    await db.update(players).set({ joinedAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(players.id, a.playerId));
    await db.insert(xpDaily).values([
      { galaxyId: w.id, playerId: a.playerId, day: day(1), source: "trade", gained: 600, awards: 3 },
      { galaxyId: w.id, playerId: a.playerId, day: day(2), source: "exploration", gained: 300, awards: 5 },
      { galaxyId: w.id, playerId: a.playerId, day: day(3), source: "missions", gained: 300, awards: 1 },
    ]);
    const log = await a.caller.progression.nextUnlocks();
    expect(log.pace).toEqual({ xpPerDay: 400, source: "recent", daysMeasured: 3 });
    expect(log.next[0]!.daysAtPace).toBeCloseTo(log.next[0]!.xpToGo / 400);
  });
});

describe("trade.routeHint — the guided first trade run", () => {
  it("plans buy-here/sell-there, and the real trades land on the promised profit", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    await chart(a.playerId, [0, 1]);

    const hint = await a.caller.trade.routeHint();
    expect(hint?.kind).toBe("buy");
    if (hint?.kind !== "buy") return;
    expect(hint).toMatchObject({ commodity: "organics", buy: { portId: w.agri.id }, sell: { portId: w.fed.id }, pathToBuy: [], pathToSell: [1] });
    expect(hint.estProfit).toBeGreaterThan(0);

    const bought = await a.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: hint.units });
    expect(bought.totals.total).toBe(hint.estCost);

    // With cargo aboard, the hint turns into "where to sell it".
    const sellHint = await a.caller.trade.routeHint();
    expect(sellHint).toMatchObject({ kind: "sell", commodity: "organics", sell: { portId: w.fed.id }, path: [1] });

    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    const sold = await a.caller.trade.sell({ portId: w.fed.id, commodity: "organics", units: hint.units });
    expect(sold.profit).toBe(hint.estProfit);
    expect(sold.player.seasonStats.profitableSells).toBe(1);

    // #502: first run banked — the guide steps aside (no free market scanner).
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    expect(await a.caller.trade.routeHint()).toBeNull();
  });

  it("only walks sectors the captain has visited — an uncharted sell port is no route (#502)", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    await db.delete(sectorVisits).where(eq(sectorVisits.playerId, a.playerId));
    // Never been to 1 (the federation buyer): nothing to suggest, even from an unvisited start.
    expect(await a.caller.trade.routeHint()).toBeNull();
    // Charting 2 (beyond 1) doesn't open a path THROUGH 1 either.
    await chart(a.playerId, [2]);
    expect(await a.caller.trade.routeHint()).toBeNull();
    // Once 1 is charted the run appears.
    await chart(a.playerId, [1]);
    expect(await a.caller.trade.routeHint()).toMatchObject({ kind: "buy", sell: { portId: w.fed.id }, pathToSell: [1] });
  });

  it("null for a captain who already has a profitable sell on the books (#502)", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await chart(a.playerId, [0, 1]);
    await db
      .update(players)
      .set({ sectorNumber: 0, stats: sql`coalesce(${players.stats}, '{}'::jsonb) || '{"profitableSells": 3}'::jsonb` })
      .where(eq(players.id, a.playerId));
    expect(await a.caller.trade.routeHint()).toBeNull();
  });

  it("a sale at a loss does not count as a profitable sell", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await a.caller.trade.buy({ portId: w.fed.id, commodity: "organics", units: 5 });
    const sold = await a.caller.trade.sell({ portId: w.fed.id, commodity: "organics", units: 5 });
    expect(sold.profit).toBeLessThan(0);
    expect(sold.player.seasonStats.profitableSells).toBe(0);
  });

  it("null when nothing in reach turns a profit", async () => {
    const id = `fh-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
    await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const });
    await buildPort(id, 0, "standard");
    const a = await enroll(id);
    expect(await a.caller.trade.routeHint()).toBeNull();
  });
});

describe("admin.telemetry.firstSession", () => {
  it("counts the funnel and names where the L1–3 quitters stopped", async () => {
    const w = await world();
    const now = Date.now();
    const yesterday = new Date(now - 86_400_000);
    const twoDaysAgo = new Date(now - 2 * 86_400_000);

    // A: joined two days ago, traded at a profit, L3, came back yesterday.
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    await a.caller.trade.buy({ portId: w.agri.id, commodity: "organics", units: 10 });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
    await a.caller.trade.sell({ portId: w.fed.id, commodity: "organics", units: 10 });
    await db.update(players).set({ joinedAt: twoDaysAgo, level: 3 }).where(eq(players.id, a.playerId));
    await db.update(gameLog).set({ at: twoDaysAgo }).where(eq(gameLog.playerId, a.playerId));
    await db.insert(gameLog).values({ userId: a.uid, galaxyId: w.id, playerId: a.playerId, action: "nav.move", at: yesterday });

    // B: joined two days ago, one move that day, never back — a quitter.
    const b = await enroll(w.id);
    await db.update(players).set({ joinedAt: twoDaysAgo }).where(eq(players.id, b.playerId));
    await db.update(gameLog).set({ at: twoDaysAgo }).where(eq(gameLog.playerId, b.playerId));
    await db.insert(gameLog).values({ userId: b.uid, galaxyId: w.id, playerId: b.playerId, action: "nav.move", at: new Date(twoDaysAgo.getTime() + 60_000) });

    // C: joined today, nothing yet — not return-eligible.
    await enroll(w.id);

    const viewerUid = `fh-view-${randomUUID().slice(0, 12)}`;
    const viewer = callerFor(viewerUid);
    await viewer.player.bootstrap({ displayName: `View ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await db.insert(adminUsers).values({ userId: viewerUid, role: "viewer" });

    const f = await viewer.admin.telemetry.firstSession({ galaxyId: w.id });
    expect(f.steps).toEqual({
      joined: 3,
      acted: 2,
      firstTrade: 1,
      firstSell: 1,
      profitableSell: 1,
      reachedL2: 1,
      reachedL3: 1,
      returnedNextDay: 1,
    });
    expect(Object.keys(f.steps)).toEqual(["joined", "acted", "firstTrade", "firstSell", "profitableSell", "reachedL2", "reachedL3", "returnedNextDay"]);
    expect(f.returnEligible).toBe(2);
    expect(f.quitters.count).toBe(1);
    expect(f.quitters.medianActions).toBe(1);
    expect(f.quitters.lastActions).toEqual([{ action: "nav.move", players: 1 }]);

    // A post-release cohort: only today's joiner.
    const today = new Date(now).toISOString().slice(0, 10);
    const recent = await viewer.admin.telemetry.firstSession({ galaxyId: w.id, joinedSince: today });
    expect(recent.steps.joined).toBe(1);
    expect(recent.returnEligible).toBe(0);
  });
});
