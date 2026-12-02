/**
 * Console pacing view (#331): admin.pacing reads xp_daily over a window of
 * completed UTC days, projects the max-level date on the galaxy's pinned
 * curve, and buckets captains into archetypes by turn-spending actions/day.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { adminUsers, createDb, galaxies, gameLog, players, seasons, seedProgressionConfig, users, xpDaily, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { computePacing, percentile } from "../util/pacing.js";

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

async function viewer() {
  const uid = `pace-view-${randomUUID().slice(0, 12)}`;
  await db.insert(users).values({ id: uid });
  await db.insert(adminUsers).values({ userId: uid, role: "viewer" });
  return callerFor(uid);
}

const utcDay = (offsetDays: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + offsetDays * DAY);
};
const iso = (d: Date) => d.toISOString().slice(0, 10);

async function world() {
  const id = `pace-${randomUUID().slice(0, 10)}`;
  await db.insert(galaxies).values({ id, name: `Pace ${id}`, status: "active", sectorCount: 2, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: `Pace ${id}`, status: "active", createdBy: "test", endAt: utcDay(60) });
  return id;
}

async function captain(galaxyId: string, handle: string, xp: number, joinedDaysAgo = 30) {
  const userId = `pace-u-${randomUUID().slice(0, 12)}`;
  await db.insert(users).values({ id: userId });
  const [p] = await db
    .insert(players)
    .values({ userId, galaxyId, handle, xp, joinedAt: utcDay(-joinedDaysAgo) })
    .returning({ id: players.id, userId: players.userId });
  return p!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedProgressionConfig(db, "pacing-tests");
});

describe("computePacing (pure)", () => {
  it("percentile interpolates and handles empties", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([0, 10], 0.9)).toBe(9);
  });

  it("projects on the pinned curve and falls back to XP terciles without game_log signal", () => {
    const today = utcDay(0);
    const out = computePacing({
      windowDays: 7,
      today,
      curve: { divisor: 10, maxLevel: 100 },
      seasonEndAt: null,
      players: [
        { playerId: "a", handle: "a", level: 1, xp: 0, joinedAt: utcDay(-30), leftAt: null, gained: { trade: 700 }, actions: 0 },
        // Joined 2 days ago: measured over 2 days, not 7.
        { playerId: "b", handle: "b", level: 1, xp: 0, joinedAt: utcDay(-2), leftAt: null, gained: { combat: 200 }, actions: 0 },
        { playerId: "c", handle: "c", level: 1, xp: 0, joinedAt: utcDay(-30), leftAt: null, gained: {}, actions: 0 },
      ],
    });
    expect(out.curve.targetXp).toBe(99 * 99 * 10);
    const a = out.players.find((p) => p.handle === "a")!;
    expect(a.xpPerDay).toBe(100);
    expect(a.daysToMax).toBe(981);
    expect(out.players.find((p) => p.handle === "b")!.xpPerDay).toBe(100);
    expect(out.players.find((p) => p.handle === "c")!.daysToMax).toBeNull();
    expect(out.archetypeBasis).toBe("xp");
    expect(out.tradeShare).toBeCloseTo(700 / 900);
  });
});

describe("admin.pacing", () => {
  it("a viewer reads median/p90 by source, trade share, raw rows, projections and archetypes", async () => {
    const galaxyId = await world();
    const ace = await captain(galaxyId, "Ace", 50_000);
    const mid = await captain(galaxyId, "Mid", 10_000);
    const low = await captain(galaxyId, "Low", 1_000);

    await db.insert(xpDaily).values([
      // Inside a 7-day window: yesterday and 3 days ago.
      { galaxyId, playerId: ace.id, day: iso(utcDay(-1)), source: "trade", gained: 7_000, awards: 10 },
      { galaxyId, playerId: ace.id, day: iso(utcDay(-3)), source: "combat", gained: 7_000, awards: 4 },
      { galaxyId, playerId: mid.id, day: iso(utcDay(-1)), source: "trade", gained: 3_500, awards: 5 },
      { galaxyId, playerId: low.id, day: iso(utcDay(-2)), source: "exploration", gained: 700, awards: 7 },
      // Today is partial — excluded. 20 days ago — outside 7d, inside 30d.
      { galaxyId, playerId: low.id, day: iso(utcDay(0)), source: "trade", gained: 99_999, awards: 1 },
      { galaxyId, playerId: low.id, day: iso(utcDay(-20)), source: "trade", gained: 30_000, awards: 1 },
    ]);
    const log = (p: { id: string; userId: string }, action: string, n: number) =>
      Array.from({ length: n }, () => ({ userId: p.userId, galaxyId, playerId: p.id, action, at: utcDay(-1) }));
    await db.insert(gameLog).values([
      ...log(ace, "nav.move", 30),
      ...log(mid, "trade.buy", 10),
      ...log(low, "nav.move", 1),
      ...log(low, "player.bootstrap", 50), // not a turn-spending action
    ]);

    const caller = await viewer();
    const out = (await caller.admin.pacing({ galaxyId, windowDays: 7 }))!;
    expect(out.galaxy.id).toBe(galaxyId);
    expect(out.measured).toBe(3);
    expect(out.windowXp).toBe(18_200);
    expect(out.tradeShare).toBeCloseTo(10_500 / 18_200);

    const byHandle = new Map(out.players.map((p) => [p.handle, p]));
    expect(byHandle.get("Ace")!.xpPerDay).toBe(2_000);
    expect(byHandle.get("Ace")!.topSource).toBe("trade");
    expect(byHandle.get("Low")!.xpPerDay).toBe(100);
    expect(byHandle.get("Low")!.actionsPerDay).toBeCloseTo(0.1);
    // Projection on the galaxy's own curve (seeded default: divisor 38, L100).
    const target = 99 * 99 * out.curve.divisor;
    expect(out.curve.targetXp).toBe(target);
    expect(byHandle.get("Ace")!.daysToMax).toBe(Math.ceil((target - 50_000) / 2_000));

    const total = out.sources.find((s) => s.source === "total")!;
    expect(total.median).toBe(500); // per-day: 2000 / 500 / 100
    const trade = out.sources.find((s) => s.source === "trade")!;
    expect(trade.median).toBe(500);

    expect(out.archetypeBasis).toBe("actions");
    expect(byHandle.get("Ace")!.archetype).toBe("hardcore");
    expect(byHandle.get("Mid")!.archetype).toBe("regular");
    expect(byHandle.get("Low")!.archetype).toBe("casual");
    expect(out.archetypes.map((a) => a.count)).toEqual([1, 1, 1]);
    expect(out.seasonDaysLeft).toBe(60);

    // The wider window picks up the 20-day-old row.
    const wide = (await caller.admin.pacing({ galaxyId, windowDays: 30 }))!;
    expect(wide.windowXp).toBe(48_200);
  });

  it("defaults to an active galaxy and refuses non-admins", async () => {
    await world();
    const out = await (await viewer()).admin.pacing({});
    expect(out?.galaxy.status).toBe("active");

    await expect(callerFor(`pace-nobody-${randomUUID()}`).admin.pacing({})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("measures a departed captain's window but not a captain who left before it", async () => {
    const galaxyId = await world();
    const gone = await captain(galaxyId, "Gone", 0);
    await db.update(players).set({ leftAt: utcDay(-20) }).where(eq(players.id, gone.id));
    await captain(galaxyId, "Here", 0);
    const out = (await (await viewer()).admin.pacing({ galaxyId, windowDays: 7 }))!;
    expect(out.players.map((p) => p.handle)).toEqual(["Here"]);
  });
});
