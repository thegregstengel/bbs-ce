/**
 * W4 "Control the Galaxy" + season scoring — #390 Dominion accrual, #391
 * boards + Galactic Dominion award, #392 countdown stories, #386 the one
 * season score, #389 Legend Leader / Protection Racket / Colonist.
 *
 * The contract under test is the season-scoring split:
 *  - the Dominion PREVIEW (accrual + boards) runs on EVERY galaxy, the live
 *    one included;
 *  - everything else applies only to a season whose `season_scoring` row was
 *    pinned at creation. A galaxy WITHOUT that row keeps its classic overall
 *    board, podium and award set exactly.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  corpLedger,
  corpMembers,
  corps,
  createDb,
  dominionAccruals,
  galaxies,
  gameConfig,
  outboxEvents,
  planets,
  players,
  ports,
  portStock,
  seasons,
  seasonSummaries,
  sectors,
  seedCaptureConfig,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PLANET_CONFIG,
  DEFAULT_SEASON_SCORING_CONFIG,
  getCycleBoundary,
  initialPortStock,
  seasonScore,
  xpForLegendRank,
} from "@bbs/domain";
import {
  getProgressionConfig,
  getSeasonScoringConfig,
  processPortUpkeep,
  runDominionAccrual,
  runDominionCountdownStory,
  runPlanetProductionTick,
} from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function adminCaller() {
  const uid = `dom-adm-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `DomAdm ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return caller;
}

/** A hand-built (UNPINNED) galaxy — the live season's shape: no season_scoring row. */
async function unpinnedWorld(opts: { endAt?: Date } = {}) {
  const id = `dom-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: `Season ${id}`, status: "active", createdBy: "test", endAt: opts.endAt ?? null });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string, patch: Record<string, unknown> = {}) {
  const uid = `dom-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Dom ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  if (Object.keys(patch).length > 0) await db.update(players).set(patch).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function makeCorp(galaxyId: string, leaderId: string, memberIds: string[] = []) {
  const [corp] = await db
    .insert(corps)
    .values({ galaxyId, name: `DomCorp ${randomUUID().slice(0, 6)}`, leaderPlayerId: leaderId, foundedByPlayerId: leaderId })
    .returning();
  await db.insert(corpMembers).values([
    { corpId: corp!.id, playerId: leaderId, role: "leader" },
    ...memberIds.map((playerId) => ({ corpId: corp!.id, playerId, role: "member" as const })),
  ]);
  for (const id of [leaderId, ...memberIds]) await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, id));
  return corp!;
}

async function makePort(galaxyId: string, patch: Record<string, unknown> = {}) {
  const standard = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber: 0, name: `Dom Port ${randomUUID().slice(0, 4)}`, archetype: "standard", ...patch })
    .returning();
  await db.insert(portStock).values(initialPortStock(standard, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

async function makePlanet(galaxyId: string, ownerPlayerId: string, patch: Record<string, unknown> = {}) {
  const [planet] = await db
    .insert(planets)
    .values({ galaxyId, sectorNumber: 0, name: `Dom World ${randomUUID().slice(0, 4)}`, planetType: "terran", ownerPlayerId, ...patch })
    .returning();
  return planet!;
}

const W = DEFAULT_SEASON_SCORING_CONFIG.dominion;

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "dom-tests");
  await seedShipCatalog(db, "dom-tests");
  await seedCaptureConfig(db, "dom-tests");
  await seedProgressionConfig(db, "dom-tests");
});

describe("#390 Dominion accrual (the PREVIEW runs on every galaxy)", () => {
  it("accrues per tick on developed ground, idempotently, and credits ports to the capturer then the leader", async () => {
    const w = await unpinnedWorld();
    const leader = await enroll(w.id);
    const capturer = await enroll(w.id);
    const rockHolder = await enroll(w.id);
    const corp = await makeCorp(w.id, leader.playerId, [capturer.playerId]);
    await makePort(w.id, { ownerCorpId: corp.id, capturedByPlayerId: capturer.playerId });
    // Developed + starbase → levels × weight + starbase; a bare rock → nothing.
    await makePlanet(w.id, leader.playerId, { structures: { factory: 3, habitat: 2 }, isStarbase: true });
    await makePlanet(w.id, rockHolder.playerId, { structures: {} });

    const scoring = await getSeasonScoringConfig(db, w.id);
    expect(scoring.dominionCounts).toBe(false); // unpinned = preview only
    const t1 = new Date(Date.now() - 2 * HOUR);
    expect((await runDominionAccrual(db, w.id, scoring, t1)).accrued).toBe(2);
    // Same boundary again (dead-man ping, retried job) — a no-op.
    expect((await runDominionAccrual(db, w.id, scoring, t1)).accrued).toBe(0);

    const rows = await db.select().from(dominionAccruals).where(eq(dominionAccruals.galaxyId, w.id));
    const of = (id: string) => rows.filter((r) => r.playerId === id);
    expect(of(capturer.playerId)).toEqual([expect.objectContaining({ points: W.pointsPerPort, ports: 1 })]);
    expect(of(leader.playerId)).toEqual([
      expect.objectContaining({ points: 5 * W.pointsPerStructureLevel + W.pointsPerStarbase, planets: 1, structureLevels: 5, starbases: 1 }),
    ]);
    expect(of(rockHolder.playerId)).toEqual([]); // bare rock ≈ 0 → no row
    expect(rows[0]!.boundaryAt.getTime()).toBe(getCycleBoundary(t1).currentBoundary.getTime());

    // The capturer leaves the corp → the port's Dominion goes to the leader.
    await db.delete(corpMembers).where(eq(corpMembers.playerId, capturer.playerId));
    await db.update(players).set({ corpId: null }).where(eq(players.id, capturer.playerId));
    const t2 = new Date(t1.getTime() + 4 * HOUR);
    await runDominionAccrual(db, w.id, scoring, t2);
    const [next] = await db
      .select()
      .from(dominionAccruals)
      .where(and(eq(dominionAccruals.playerId, leader.playerId), eq(dominionAccruals.boundaryAt, getCycleBoundary(t2).currentBoundary)));
    expect(next).toMatchObject({ ports: 1, points: W.pointsPerPort + 5 * W.pointsPerStructureLevel + W.pointsPerStarbase });
  });

  it("boards: solo + corp, season + last-30-days, totals only — and the live overall board is untouched", async () => {
    const w = await unpinnedWorld();
    const a = await enroll(w.id, { xp: 50_000 });
    const b = await enroll(w.id, { xp: 70_000 });
    const viewer = await enroll(w.id, { xp: 10 });
    const corp = await makeCorp(w.id, a.playerId, [b.playerId]);
    // A hidden planet (#338) scores like any other — the board never says where.
    await makePlanet(w.id, a.playerId, { structures: { factory: 4 }, sectorNumber: 0 });
    await makePort(w.id, { ownerCorpId: corp.id, capturedByPlayerId: b.playerId });
    const scoring = await getSeasonScoringConfig(db, w.id);
    await runDominionAccrual(db, w.id, scoring);
    // An old accrual for `a`, outside the 30-day window.
    await db.insert(dominionAccruals).values({ galaxyId: w.id, playerId: a.playerId, boundaryAt: new Date(Date.now() - 40 * DAY), points: 9_000, planets: 1 });

    const aNow = 4 * W.pointsPerStructureLevel;
    const bNow = W.pointsPerPort;
    const season = await viewer.caller.screens.leaderboard({ category: "dominion" });
    expect(season.scoreKind).toBe("dominion");
    expect(season.dominionCounts).toBe(false);
    expect(season.players.map((p) => [p.playerId, p.score, p.secondaryScore])).toEqual([
      [a.playerId, 9_000 + aNow, aNow],
      [b.playerId, bNow, bNow],
    ]);
    expect(season.corps).toEqual([
      { corpId: corp.id, corpName: corp.name, score: 9_000 + aNow + bNow, members: 2, secondaryScore: aNow + bNow },
    ]);
    const recent = await viewer.caller.screens.leaderboard({ category: "dominionRecent" });
    // bNow (a port) > aNow (4 levels): the recent window reorders the board.
    expect(recent.players.map((p) => [p.playerId, p.score])).toEqual([
      [b.playerId, bNow],
      [a.playerId, aNow],
    ]);
    expect(recent.corps[0]).toMatchObject({ score: aNow + bNow, secondaryScore: 9_000 + aNow + bNow });
    // Totals only: nothing locational crosses.
    expect(JSON.stringify(season)).not.toMatch(/sector/i);

    // The live (unpinned) overall board is exactly today's: raw XP.
    const overall = await viewer.caller.screens.leaderboard({ category: "overall" });
    expect(overall.scoreKind).toBe("xp");
    expect(overall.players.slice(0, 2).map((p) => [p.playerId, p.score])).toEqual([
      [b.playerId, 70_000],
      [a.playerId, 50_000],
    ]);

    // Console view of the same boards.
    const admin = await adminCaller();
    const consoleView = await admin.admin.galaxies.dominion({ galaxyId: w.id });
    expect(consoleView.rules.dominionCounts).toBe(false);
    expect(consoleView.players[0]).toMatchObject({ playerId: a.playerId, season: 9_000 + aNow, recent: aNow });
    expect(consoleView.corps[0]).toMatchObject({ corpId: corp.id, members: 2 });
  });

  it("tallies the season's port levy per corp and the export dividend per captain (#389 inputs)", async () => {
    const w = await unpinnedWorld();
    const holder = await enroll(w.id);
    const corp = await makeCorp(w.id, holder.playerId);
    await makePort(w.id, { ownerCorpId: corp.id });
    await processPortUpkeep(db, w.id, DEFAULT_CAPTURE_CONFIG);
    const levyRows = await db.select().from(corpLedger).where(and(eq(corpLedger.corpId, corp.id), eq(corpLedger.action, "port_levy")));
    const [c] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(levyRows.length).toBe(1);
    expect(c!.levyCollected).toBe(levyRows[0]!.amount);
    expect(c!.levyCollected).toBeGreaterThan(0);

    await makePlanet(w.id, holder.playerId, { structures: { factory: 2 }, population: 2_000, storage: {}, nextTick: null });
    const [before] = await db.select().from(players).where(eq(players.id, holder.playerId));
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 5 * HOUR));
    const [after] = await db.select().from(players).where(eq(players.id, holder.playerId));
    const dividend = after!.bankCredits - before!.bankCredits;
    expect(dividend).toBeGreaterThan(0);
    expect((after!.stats as Record<string, number>).planetExportBanked).toBe(dividend);
  });
});

describe("a galaxy WITHOUT the pinned rules behaves exactly as before", () => {
  it("no countdown story; classic podium formula; no Dominion/Legend/Racket/Colonist awards", async () => {
    const w = await unpinnedWorld({ endAt: new Date(Date.now() + 2 * DAY) });
    const admin = await adminCaller();
    const top = await enroll(w.id, { xp: 40_000, credits: 2_000_000, stats: { kills: 3, planetExportBanked: 50_000 } });
    const other = await enroll(w.id, { xp: 30_000, credits: 10_000 });
    const corp = await makeCorp(w.id, top.playerId, [other.playerId]);
    await db.update(corps).set({ levyCollected: 77_000 }).where(eq(corps.id, corp.id));
    await makePlanet(w.id, other.playerId, { structures: { factory: 8, habitat: 8, citadel: 8 }, isStarbase: true });
    const scoring = await getSeasonScoringConfig(db, w.id);
    await runDominionAccrual(db, w.id, scoring);

    expect((await runDominionCountdownStory(db, w.id, scoring)).posted).toBeNull();
    const stories = await db.select().from(outboxEvents).where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "DominionStandings")));
    expect(stories).toEqual([]);

    const { standings } = await admin.season.end({ seasonId: w.id });
    // Legacy formula — Dominion points do NOT enter an unpinned podium.
    expect(standings.find((s) => s.playerId === other.playerId)!.score).toBe(30_000 * 10 + Math.floor(10_000 / 1000));
    const [summary] = await db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, w.id));
    const categories = (summary!.categoryWinners as Array<{ category: string }>).map((x) => x.category);
    for (const cat of ["dominion", "dominion_corp", "legend_leader", "protection_racket", "colonist"]) {
      expect(categories).not.toContain(cat);
    }
    expect(categories).toContain("podium_1");
  });
});

describe("a NEWLY CREATED season gets the next-season rules (pinned at creation)", () => {
  it("pins season_scoring; one season score on the overall board + podium; countdown stories; the new awards", async () => {
    const admin = await adminCaller();
    const id = `dom-new-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id, name: "Dominion Season", seed: "s", sectorCount: 60, maxPlayers: 10, durationDays: 30 });
    const [pinned] = await db
      .select()
      .from(gameConfig)
      .where(and(eq(gameConfig.scope, `galaxy:${id}`), eq(gameConfig.key, "season_scoring"), eq(gameConfig.active, true)));
    expect(pinned!.value).toMatchObject({ dominionCounts: true, unifiedScore: true, economyAwards: true });
    const scoring = await getSeasonScoringConfig(db, id);
    expect(scoring).toMatchObject({ dominionCounts: true, unifiedScore: true, economyAwards: true });

    const progression = await getProgressionConfig(db, id);
    const legendXp = Math.ceil(xpForLegendRank(2, progression)!);
    const lord = await enroll(id, { xp: 40_000, credits: 300_000, stats: { kills: 2 } });
    const wingman = await enroll(id, { xp: 30_000, credits: 50_000, stats: { planetExportBanked: 12_345 } });
    const legend = await enroll(id, { xp: legendXp, credits: 1_000 });
    const solo = await enroll(id, { xp: 1_000 });
    const corp = await makeCorp(id, lord.playerId, [wingman.playerId]);
    await db.update(corps).set({ levyCollected: 88_000 }).where(eq(corps.id, corp.id));
    const [sector] = await db.select({ n: sectors.number }).from(sectors).where(eq(sectors.galaxyId, id)).limit(1);
    await makePlanet(id, lord.playerId, { sectorNumber: sector!.n, structures: { factory: 6, habitat: 4 }, isStarbase: true });
    await makePlanet(id, solo.playerId, { sectorNumber: sector!.n, structures: { factory: 1 } });
    await runDominionAccrual(db, id, scoring, new Date(Date.now() - 4 * HOUR));
    await runDominionAccrual(db, id, scoring);
    const lordDominion = 2 * (10 * W.pointsPerStructureLevel + W.pointsPerStarbase);

    // #386 — the overall board ranks the ONE season score (Dominion included).
    const overall = await solo.caller.screens.leaderboard({ category: "overall" });
    expect(overall.scoreKind).toBe("seasonScore");
    const lordRow = overall.players.find((p) => p.playerId === lord.playerId)!;
    expect(lordRow.score).toBe(seasonScore({ xp: 40_000, netWorth: 300_000, kills: 2, dominion: lordDominion }));
    const board = await solo.caller.screens.leaderboard({ category: "dominion" });
    expect(board.dominionCounts).toBe(true);

    // #392 — final 7 days: one story per day-slot, exactly once.
    const now = new Date();
    await db.update(seasons).set({ endAt: new Date(now.getTime() + 2.5 * DAY) }).where(eq(seasons.id, id));
    expect((await runDominionCountdownStory(db, id, scoring, now)).posted).toBe("dominion_3");
    expect((await runDominionCountdownStory(db, id, scoring, now)).posted).toBeNull();
    const [story] = await db.select().from(outboxEvents).where(and(eq(outboxEvents.galaxyId, id), eq(outboxEvents.eventType, "DominionStandings")));
    expect(story!.playerId).toBeNull(); // public lane
    expect(story!.payload).toMatchObject({ leaderCorpName: corp.name, daysLeft: 3, soloLeaderPlayerId: lord.playerId });
    expect(story!.payload as Record<string, unknown>).not.toHaveProperty("corpId"); // would confine it to one corp's lane
    // Outside the window: nothing.
    await db.update(seasons).set({ endAt: new Date(now.getTime() + 20 * DAY) }).where(eq(seasons.id, id));
    expect((await runDominionCountdownStory(db, id, scoring, now)).posted).toBeNull();

    // Season end — the podium is the one score; the new awards land.
    const { standings } = await admin.season.end({ seasonId: id });
    expect(standings.find((s) => s.playerId === lord.playerId)!.score).toBe(lordRow.score);
    const [summary] = await db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, id));
    const winners = summary!.categoryWinners as Array<{ category: string; playerId: string; label: string; value: number }>;
    expect(winners.find((x) => x.category === "dominion")).toMatchObject({ playerId: lord.playerId, label: "Galactic Dominion", value: lordDominion });
    expect(winners.find((x) => x.category === "dominion_corp")).toMatchObject({ playerId: lord.playerId });
    expect(winners.find((x) => x.category === "legend_leader")).toMatchObject({ playerId: legend.playerId, label: "Legend Leader", value: 2 });
    expect(winners.find((x) => x.category === "protection_racket")).toMatchObject({ value: 88_000 });
    expect(winners.find((x) => x.category === "colonist")).toMatchObject({ playerId: wingman.playerId, value: 12_345 });
  });
});
