/**
 * #342 — Iron Will was uncollectable (nothing wrote players.stats.longestStreak)
 * and contrabandSold never reached the lifetime career totals.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  gameLog,
  players,
  seasons,
  seasonSummaries,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  streaks,
  users,
  type Db,
} from "@bbs/db";
import { utcDay } from "@bbs/domain";
import { backfillSeasonLongestStreaks } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const DAY = 86_400_000;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `iw-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: `Season ${id}`, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `iw-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Iw ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

async function statsOf(playerId: string): Promise<Record<string, number>> {
  const [p] = await db.select({ stats: players.stats }).from(players).where(eq(players.id, playerId));
  return p!.stats as Record<string, number>;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "iw-tests");
  await seedShipCatalog(db, "iw-tests");
  await seedProgressionConfig(db, "iw-tests");
});

describe("Iron Will (#342)", () => {
  it("the streak writer records the season's longest streak, never lowers it, and the ceremony awards Iron Will", async () => {
    const w = await world();
    const adminUid = `iw-adm-${randomUUID().slice(0, 12)}`;
    await callerFor(adminUid).player.bootstrap({ displayName: "Iron Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });

    const streaker = await enroll(w.id);
    const casual = await enroll(w.id);

    // Day 1 for both.
    await streaker.caller.nav.move({ fromSector: 0, toSector: 1 });
    await casual.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect((await statsOf(streaker.playerId)).longestStreak).toBe(1);
    expect((await statsOf(casual.playerId)).longestStreak).toBe(1);

    // Streaker acted every day up to yesterday (6 days) — today makes 7.
    await db
      .update(streaks)
      .set({ current: 6, longest: 6, lastActionDay: utcDay(new Date(Date.now() - DAY)), graceUsed: false })
      .where(eq(streaks.userId, streaker.uid));
    await streaker.caller.nav.move({ fromSector: 1, toSector: 0 });
    expect((await statsOf(streaker.playerId)).longestStreak).toBe(7);

    // The streak lapses and restarts at 1 — the season record keeps 7.
    await db
      .update(streaks)
      .set({ current: 7, lastActionDay: utcDay(new Date(Date.now() - 6 * DAY)), graceUsed: true })
      .where(eq(streaks.userId, streaker.uid));
    await streaker.caller.nav.move({ fromSector: 0, toSector: 1 });
    const [row] = await db.select().from(streaks).where(eq(streaks.userId, streaker.uid));
    expect(row!.current).toBe(1);
    expect((await statsOf(streaker.playerId)).longestStreak).toBe(7);

    await callerFor(adminUid).season.end({ seasonId: w.id });
    const [summary] = await db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, w.id));
    const winners = summary!.categoryWinners as Array<{ category: string; playerId: string; label: string; value: number }>;
    expect(winners.find((x) => x.category === "longestStreak")).toMatchObject({
      playerId: streaker.playerId,
      label: "Iron Will",
      value: 7,
    });
    const [account] = await db.select().from(users).where(eq(users.id, streaker.uid));
    const awards = (account!.lifetimeStats as { awards?: Array<{ category: string }> }).awards ?? [];
    expect(awards).toContainEqual(expect.objectContaining({ category: "longestStreak" }));
  });

  it("back-fill replays game_log streak days from the join day, is idempotent, and never lowers a value", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY);
    // Joined 3 days ago; acted 4 (pre-season — still part of the running
    // account streak), 3, 2 and 1 days ago. A non-turn-spending action on day
    // 0 must NOT count.
    await db.update(players).set({ joinedAt: at(3), stats: {} }).where(eq(players.id, a.playerId));
    await db.insert(gameLog).values([
      ...[4, 3, 3, 2, 1].map((d) => ({ userId: a.uid, galaxyId: w.id, playerId: a.playerId, action: "trade.buy", details: {}, at: at(d) })),
      { userId: a.uid, galaxyId: w.id, playerId: a.playerId, action: "corps.create", details: {}, at: at(0) },
    ]);
    // b already holds a higher live-recorded value than its replay.
    await db.update(players).set({ joinedAt: at(1), stats: { longestStreak: 9 } }).where(eq(players.id, b.playerId));
    await db.insert(gameLog).values({ userId: b.uid, galaxyId: w.id, playerId: b.playerId, action: "nav.move", details: {}, at: at(1) });

    const first = await backfillSeasonLongestStreaks(db);
    expect(first.raised).toBeGreaterThanOrEqual(1);
    expect((await statsOf(a.playerId)).longestStreak).toBe(4);
    expect((await statsOf(b.playerId)).longestStreak).toBe(9);

    await backfillSeasonLongestStreaks(db);
    expect((await statsOf(a.playerId)).longestStreak).toBe(4);
  });
});

describe("contrabandSold lifetime rollup (#342)", () => {
  it("season end adds the season's contrabandSold to the account's lifetime totals", async () => {
    const w = await world();
    const adminUid = `iw-adm-${randomUUID().slice(0, 12)}`;
    await callerFor(adminUid).player.bootstrap({ displayName: "Iron Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });
    const s = await enroll(w.id);
    await db.update(players).set({ stats: { contrabandSold: 40 } }).where(eq(players.id, s.playerId));
    await db.update(users).set({ lifetimeStats: { contrabandSold: 10 } }).where(eq(users.id, s.uid));

    await callerFor(adminUid).season.end({ seasonId: w.id });
    const [account] = await db.select().from(users).where(eq(users.id, s.uid));
    expect((account!.lifetimeStats as Record<string, number>).contrabandSold).toBe(50);
  });
});
