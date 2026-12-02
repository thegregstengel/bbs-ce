/**
 * Wave 4 — field rot (gaps #28–#39).
 *
 * Six screen fields that shipped as hardcoded empties or permanent zeros.
 * Each one is a whole-stack fix: this file asserts the SERVER halves (the
 * client seam only renames), plus the one write path the Achiever board
 * needed before it could mean anything.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  events,
  galaxies,
  outboxEvents,
  planets,
  playerEventProgress,
  playerGoals,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  sectorVisits,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  streaks,
  users,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, initialPortStock } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { settleCombatOutcome } from "../repos/pvpSettlement.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function sfWorld(opts: { startAt?: Date; endAt?: Date } = {}) {
  const id = `sf-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({
    id,
    galaxyId: id,
    name: `Season ${id}`,
    status: "active",
    createdBy: "test",
    ...(opts.startAt ? { startAt: opts.startAt } : {}),
    ...(opts.endAt ? { endAt: opts.endAt } : {}),
  });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "fed_core" as const, territory: "federation" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "SF Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "SF World", planetType: "terran" }).returning();
  return { id, portId: port!.id, planet: planet! };
}

async function enroll(galaxyId: string) {
  const uid = `sf-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `SF ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "sf-tests");
  await seedShipCatalog(db, "sf-tests");
  await seedProgressionConfig(db, "sf-tests");
});

describe("gap #30 — season context on the leaderboard", () => {
  it("season.current answers the caller's OWN season with the clock attached", async () => {
    const startAt = new Date(Date.now() - 11 * 86_400_000 - 3_600_000); // 11 days + a bit in
    const endAt = new Date(startAt.getTime() + 30 * 86_400_000);
    const w = await sfWorld({ startAt, endAt });
    const a = await enroll(w.id);

    const season = await a.caller.season.current();
    expect(season).toMatchObject({
      seasonId: w.id,
      galaxyId: w.id,
      name: `Season ${w.id}`,
      status: "active",
      dayNumber: 12,
      totalDays: 30,
      currentPlayers: 1,
    });
    expect(season!.msRemaining).toBeGreaterThan(0);
    expect(season!.endAt).toBe(endAt.toISOString());
  });

  it("falls back to createdAt when a season never stamped startAt, and stays null for the unenrolled", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    const season = await a.caller.season.current();
    // A season row created moments ago is on day one with no planned end.
    expect(season).toMatchObject({ dayNumber: 1, totalDays: null, msRemaining: null });
    expect(season!.startAt).not.toBeNull();

    const drifter = callerFor(`sf-uid-${randomUUID().slice(0, 15)}`);
    await drifter.player.bootstrap({ displayName: `Drift ${randomUUID().slice(0, 6)}` });
    expect(await drifter.season.current()).toBeNull();
  });

  it("the headcount is THIS season's, not every enrolled player in the database", async () => {
    // Regression: drizzle renders `${table.column}` unqualified inside a
    // select projection, so the templated correlated subquery compiled to
    // `where "galaxy_id" = "galaxy_id"` — always true. season.list has been
    // advertising the whole DB's player count for every season since it
    // shipped, and season.current inherited it by copy.
    const mine = await sfWorld();
    const theirs = await sfWorld();
    const a = await enroll(mine.id);
    await enroll(theirs.id);
    await enroll(theirs.id);

    expect((await a.caller.season.current())!.currentPlayers).toBe(1);
    const listed = await a.caller.season.list();
    expect(listed.find((s: { id: string }) => s.id === mine.id)!.currentPlayers).toBe(1);
    expect(listed.find((s: { id: string }) => s.id === theirs.id)!.currentPlayers).toBe(2);
  });
});

describe("gap #32 — the Achiever leaderboard, and the stat it needed", () => {
  it("claiming a goal tier writes stats.goalsCompleted and the board ranks on it", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);

    // Nothing claimed yet: the category exists and simply has no leaders.
    const empty = await a.caller.screens.leaderboard({ category: "achiever" });
    expect(empty.category).toBe("achiever");
    expect(empty.players.every((p: { score: number }) => p.score === 0)).toBe(true);

    await db
      .insert(playerGoals)
      .values({ playerId: a.playerId, goalId: "cargo-mover", progress: 2_500, tiersClaimed: [] });
    await a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });
    await a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Silver" });

    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.stats as Record<string, number>).goalsCompleted).toBe(2);

    const board = await a.caller.screens.leaderboard({ category: "achiever" });
    expect(board.players[0]).toMatchObject({ playerId: a.playerId, score: 2, isMe: true });
    // The other captain has claimed nothing and ranks below, not above.
    const other = board.players.find((p: { playerId: string }) => p.playerId === b.playerId);
    expect(other?.score ?? 0).toBe(0);
  });
});

describe("gap #29 — 'Your Recent Highlights'", () => {
  it("screens.feed returns the caller's own major/critical stories, and only those", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);

    await db.insert(outboxEvents).values([
      // Mine, critical → a highlight.
      { galaxyId: w.id, playerId: a.playerId, eventType: "CombatResolved", payload: { attackerHandle: "x" } },
      // Mine, but ambient chatter → the stream, not the reel.
      { galaxyId: w.id, playerId: a.playerId, eventType: "PlayerJoined", payload: { handle: "x" } },
      // Someone else's fight → never mine to highlight.
      { galaxyId: w.id, playerId: b.playerId, eventType: "CombatResolved", payload: { attackerHandle: "y" } },
      // Public and major → the galaxy's story, still not "your" highlight.
      { galaxyId: w.id, playerId: null, eventType: "PortCaptured", payload: { portName: "p" } },
    ]);

    const feed = await a.caller.screens.feed();
    const types = feed.highlights.map((h: { eventType: string }) => h.eventType);
    expect(types).toEqual(["CombatResolved"]);
    expect(feed.highlights[0]!.private).toBe(true);
    // Highlights carry the same reaction envelope the stream items do, so
    // the card renders live chips instead of a second round trip.
    expect(feed.highlights[0]).toHaveProperty("reactions");
    expect(feed.highlights[0]).toHaveProperty("myReactions");
  });

  it("ignores rows older than the week-long window", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    const [stale] = await db
      .insert(outboxEvents)
      .values({ galaxyId: w.id, playerId: a.playerId, eventType: "ContrabandSeized", payload: {} })
      .returning();
    await db
      .update(outboxEvents)
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where(eq(outboxEvents.id, stale!.id));

    const feed = await a.caller.screens.feed();
    expect(feed.highlights).toHaveLength(0);
    // …but it is still in the stream itself — the window is a highlight
    // rule, not a feed retention rule.
    expect(feed.events.some((e: { id: number }) => e.id === stale!.id)).toBe(true);
  });
});

describe("gap #36 — away summary: turn refills + expiring missions", () => {
  it("returns the server's refill tally and turn cap", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    const since = new Date(Date.now() - 25 * 3_600_000).toISOString(); // a day away
    const summary = await a.caller.utilities.awaySummary({ since });
    // A 25h window crosses six or seven 4h boundaries depending where it
    // started; either way the client's old floor(25/4)=6 was a guess, and
    // the cap is config, never a literal 250 in the seam.
    expect(summary.refillsWhileAway).toBeGreaterThanOrEqual(6);
    expect(summary.maxTurns).toBeGreaterThan(0);
  });

  it("warns about enrolled events about to lapse, flags unclaimed rewards, and ignores the rest", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    const soon = new Date(Date.now() + 3 * 3_600_000);
    const later = new Date(Date.now() + 5 * 86_400_000);

    const mk = async (suffix: string, endAt: Date, status: string) => {
      const id = `${w.id}-evt-${suffix}`;
      await db.insert(events).values({
        id,
        galaxyId: w.id,
        cadence: "daily",
        status: "active",
        title: `Event ${suffix}`,
        description: "d",
        endAt,
        objectives: [],
        rewards: {},
      });
      await db.insert(playerEventProgress).values({ eventId: id, playerId: a.playerId, status, progress: {} });
      return id;
    };
    const lapsing = await mk("soon", soon, "active");
    const banked = await mk("banked", soon, "completed");
    await mk("later", later, "active"); // outside the 24h horizon
    await mk("done", soon, "claimed"); // already paid — nothing to lose

    const summary = await a.caller.utilities.awaySummary({ since: new Date(Date.now() - 3_600_000).toISOString() });
    const ids = summary.expiringMissions.map((m: { id: string }) => m.id);
    expect(ids.sort()).toEqual([banked, lapsing].sort());
    const bankedRow = summary.expiringMissions.find((m: { id: string }) => m.id === banked)!;
    expect(bankedRow.unclaimedReward).toBe(true);
    expect(bankedRow.hoursUntilExpiry).toBe(3);
    expect(summary.expiringMissions.find((m: { id: string }) => m.id === lapsing)!.unclaimedReward).toBe(false);
  });
});

describe("gap #39 — public profile: engagement + the twelve-field career block", () => {
  it("sends missions/goals/best-streak and the full lifetime block", async () => {
    const w = await sfWorld();
    const viewer = await enroll(w.id);
    const target = await enroll(w.id);

    await db
      .update(players)
      .set({ stats: { kills: 3, missionsCompleted: 9, goalsCompleted: 4 } })
      .where(eq(players.id, target.playerId));
    await db.insert(streaks).values({ userId: target.uid, current: 2, longest: 17 });
    await db
      .update(users)
      .set({
        lifetimeStats: {
          kills: 40,
          deaths: 11,
          creditsEarned: 900_000,
          missionsCompleted: 30,
          goalsCompleted: 12,
          bountiesCollected: 5,
          pvpWins: 8,
          pvpLosses: 3,
          federationKills: 20,
          pirateKills: 6,
          tradesCompleted: 250,
          sectorsExplored: 400,
          seasonsPlayed: 2,
        },
      })
      .where(eq(users.id, target.uid));

    const profile = await viewer.caller.utilities.publicProfile({ playerId: target.playerId });
    // 2 archived + the season being played (publicProfile only resolves an
    // ACTIVE enrollment, so the in-flight season always counts).
    expect(profile).toMatchObject({ missionsCompleted: 9, goalsCompleted: 4, bestStreak: 17, seasonsPlayed: 3 });
    expect(Object.keys(profile.lifetimeStats).sort()).toEqual(
      [
        "bountiesCollected",
        "creditsEarned",
        "deaths",
        "federationKills",
        "goalsCompleted",
        "kills",
        "missionsCompleted",
        "npcWins", // #582
        "pirateKills",
        "pvpLosses",
        "pvpWins",
        "sectorsExplored",
        "tradesCompleted",
      ].sort()
    );
    expect(profile.lifetimeStats).toMatchObject({ pvpWins: 8, pvpLosses: 3, tradesCompleted: 250 });
  });

  it("a captain with no career yet gets zeros, never a missing block", async () => {
    const w = await sfWorld();
    const viewer = await enroll(w.id);
    const target = await enroll(w.id);
    const profile = await viewer.caller.utilities.publicProfile({ playerId: target.playerId });
    expect(profile.bestStreak).toBe(0);
    expect(profile.lifetimeStats.pvpWins).toBe(0);
  });
});

describe("gap #39 — the PvP record the settlement never kept", () => {
  it("a decisive PvP fight books a win for one side and a loss for the other; escapes book neither", () => {
    const side = () => ({ alignment: 0, stats: {} as Record<string, number>, pvpImmuneUntil: null });
    const now = new Date();
    const base = { alignmentDelta: { attacker: 0, defender: 0 }, defenderDestroyed: false, now };

    const won = settleCombatOutcome({ attacker: side(), defender: side(), winner: "attacker", ...base });
    expect(won.attacker.stats.pvpWins).toBe(1);
    expect(won.defender!.stats.pvpLosses).toBe(1);
    // Driving someone off is a win even with no wreck: `kills` still counts
    // destruction only, which is exactly why the record was needed.
    expect(won.attacker.stats.kills).toBeUndefined();

    const lost = settleCombatOutcome({ attacker: side(), defender: side(), winner: "defender", ...base });
    expect(lost.attacker.stats.pvpLosses).toBe(1);
    expect(lost.defender!.stats.pvpWins).toBe(1);

    const fled = settleCombatOutcome({ attacker: side(), defender: side(), winner: "escape", ...base });
    expect(fled.attacker.stats.pvpWins).toBeUndefined();
    expect(fled.attacker.stats.pvpLosses).toBeUndefined();
    expect(fled.defender!.stats.pvpWins).toBeUndefined();

    // PvE is untouched: no defender row, no PvP record.
    const pve = settleCombatOutcome({ attacker: side(), defender: null, winner: "attacker", ...base });
    expect(pve.attacker.stats.pvpWins).toBeUndefined();
  });
});

describe("gap #28 — the ship screen's Flight Log", () => {
  it("screens.ship carries the viewer's recent sector visits", async () => {
    const w = await sfWorld();
    const a = await enroll(w.id);
    await db.insert(sectorVisits).values({
      playerId: a.playerId,
      sectorNumber: 1,
      visitCount: 4,
      lastVisitedAt: new Date(Date.now() - 60_000),
    });

    const screen = await a.caller.screens.ship();
    const visits = screen.sector.recentVisits;
    const one = visits.find((v: { number: number }) => v.number === 1);
    expect(one).toMatchObject({ visitCount: 4, region: "fed_core", territory: "federation" });
    expect(typeof one!.lastVisitedAt).toBe("string");
  });
});
