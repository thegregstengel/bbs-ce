/** Player utilities — push tokens, prefs, search, profiles, away summary. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { listPushTokens } from "../repos/push.js";
import { getProgressionConfig } from "../repos/config.js";
import { DEFAULT_PROGRESSION_CONFIG, paragonXpStepOf, xpForLevel } from "@bbs/domain";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function utilWorld() {
  const id = `utl-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "Utility World", planetType: "terran" }).returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, handle?: string) {
  const uid = `utl-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: handle ?? `Utl ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 300_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "utl-tests");
  await seedShipCatalog(db, "utl-tests");
});

describe("push + prefs", () => {
  it("tokens cap at 5 most-recent, dedupe, unregister; prefs default on and merge", async () => {
    const w = await utilWorld();
    const a = await enroll(w.id);
    for (let i = 0; i < 7; i++) {
      await a.caller.utilities.registerPush({ token: `fcm-token-${i}-${"x".repeat(10)}`, platform: "android" });
    }
    const rows = await listPushTokens(db, a.uid);
    expect(rows).toHaveLength(5);
    expect(rows[0]!.token).toContain("fcm-token-6"); // most recent first
    expect(rows[0]!.platform).toBe("android"); // the tag the sender branches on
    await a.caller.utilities.registerPush({ token: rows[2]!.token }); // re-register → no dupe
    expect(await listPushTokens(db, a.uid)).toHaveLength(5);
    await a.caller.utilities.unregisterPush({ token: rows[2]!.token });
    expect(await listPushTokens(db, a.uid)).toHaveLength(4);

    const prefs = await a.caller.utilities.notificationPrefs();
    // Full category record (NOTIFICATION_PREF_CATEGORIES in @bbs/contracts),
    // opt-out semantics — everything defaults on, incl. the client's
    // pushEnabled master switch and v1-parity keys.
    expect(prefs).toEqual({
      pushEnabled: true,
      seasonCountdown: true,
      combat: true,
      missions: true,
      economy: true,
      season: true,
      corp: true,
      social: true,
    });
    const updated = await a.caller.utilities.setNotificationPrefs({ combat: false, pushEnabled: false });
    expect(updated.combat).toBe(false);
    expect(updated.pushEnabled).toBe(false);
    expect(updated.season).toBe(true);
    // Partial updates merge — a later single-key write keeps earlier opt-outs.
    const merged = await a.caller.utilities.setNotificationPrefs({ missions: false });
    expect(merged).toMatchObject({ combat: false, pushEnabled: false, missions: false, seasonCountdown: true });
  });
});

describe("search + profile", () => {
  it("prefix search finds season-mates; public profile is display-only with prestige", async () => {
    const w = await utilWorld();
    const finder = await enroll(w.id);
    const target = await enroll(w.id, `Zebulon ${randomUUID().replace(/-/g, "").slice(0, 5)}`);
    await db.update(players).set({ stats: { kills: 7 }, alignment: 800 }).where(eq(players.id, target.playerId));
    await db
      .update(users)
      .set({ lifetimeStats: { kills: 120, creditsEarned: 2_000_000, seasonsPlayed: 3, awards: [{ id: "x" }] } })
      .where(eq(users.id, target.uid));

    const found = await finder.caller.utilities.search({ query: "Zebulon" });
    expect(found.players.some((p: { id: string }) => p.id === target.playerId)).toBe(true);

    const profile = await finder.caller.utilities.publicProfile({ playerId: target.playerId });
    expect(profile).toMatchObject({
      side: "federation",
      alignmentTier: "Hero",
      kills: 7,
      // 3 archived + the season being played. publicProfile only ever
      // resolves an ACTIVE enrollment, so the in-flight season always counts.
      seasonsPlayed: 4,
    });
    expect(profile.titles).toContain("Centurion"); // 120 lifetime kills
    expect(profile.prestigeTier.name).toBeTruthy();
    // W1b #346: L50 on the lawful track (alignment 800 ≥ +300).
    expect(profile).toMatchObject({ levelRank: "Captain", rankTitle: "Captain", rankTrack: "lawful", paragon: 0 });
    expect(profile.milestoneBadges.map((b: { key: string }) => b.key)).toEqual([
      "level_10",
      "level_20",
      "level_30",
      "level_40",
      "level_50",
    ]);
  });

  it("#494: another captain's lifetime credits are bucketed; your own stay exact", async () => {
    const w = await utilWorld();
    const viewer = await enroll(w.id);
    const target = await enroll(w.id);
    await db.update(players).set({ credits: 345_678, bankCredits: 12_345 }).where(eq(players.id, target.playerId));
    await db.update(users).set({ lifetimeStats: { creditsEarned: 2_000_000 } }).where(eq(users.id, target.uid));
    const exact = 2_000_000 + 345_678 + 12_345; // 2,358,023

    const seen = await viewer.caller.utilities.publicProfile({ playerId: target.playerId });
    expect(seen.lifetimeStats.creditsEarned).toBe(2_300_000);

    const own = await target.caller.utilities.publicProfile({ playerId: target.playerId });
    expect(own.lifetimeStats.creditsEarned).toBe(exact);
  });
});

describe("captain identity (W1b #346/#347/#348)", () => {
  it("rank title follows the alignment track; Legend shows on profile, board, and me", async () => {
    const w = await utilWorld();
    const viewer = await enroll(w.id);
    const vet = await enroll(w.id);
    const progression = await getProgressionConfig(db, w.id).catch(() => DEFAULT_PROGRESSION_CONFIG);
    const capXp = xpForLevel(progression.curve.maxLevel ?? 100, progression.curve);
    const step = paragonXpStepOf(progression);
    // A ladder-finisher with 3 full Legend steps banked, flying outlaw.
    await db
      .update(players)
      .set({ level: 100, xp: capXp + 3 * step + 7, alignment: -650 })
      .where(eq(players.id, vet.playerId));

    const profile = await viewer.caller.utilities.publicProfile({ playerId: vet.playerId });
    expect(profile).toMatchObject({ rankTitle: "Evil Scourge", levelRank: "Evil Scourge", rankTrack: "outlaw", paragon: 3 });
    expect(profile.milestoneBadges.at(-1)).toMatchObject({ key: "paragon:3", label: "Legend 3" });

    const board = await viewer.caller.screens.leaderboard({ category: "overall", limit: 10 });
    const row = board.players.find((p) => p.playerId === vet.playerId)!;
    expect(row).toMatchObject({ rankTitle: "Evil Scourge", rankTrack: "outlaw", paragon: 3, level: 100 });
    // The raw alignment score never crosses the board.
    expect(row).not.toHaveProperty("alignment");

    const me = await vet.caller.player.me();
    expect(me.enrollment?.identity).toMatchObject({
      rankTitle: "Evil Scourge",
      rankTrack: "outlaw",
      paragon: { rank: 3, xpIntoRank: 7, xpStep: step },
      nextMilestone: null, // past the ladder: Legend is the road now
    });

    // Alignment swings re-title live — nothing is stored.
    await db.update(players).set({ alignment: 0, level: 79 }).where(eq(players.id, vet.playerId));
    const swung = await vet.caller.player.me();
    expect(swung.enrollment?.identity?.rankTitle).toBe("Shipping Magnate");
    expect(swung.enrollment?.identity?.nextMilestone?.level).toBe(80);
  });
});

describe("away summary", () => {
  it("returns your private channel since a timestamp + planets whose storage is full", async () => {
    const w = await utilWorld();
    const a = await enroll(w.id);
    const since = new Date(Date.now() - 60_000).toISOString();
    await a.caller.planets.claim({ planetId: w.planet.id }); // v2.0.4: PlanetClaimed is PUBLIC now
    // The away summary reads the PRIVATE channel only — seed one directly.
    await db.insert(outboxEvents).values({ galaxyId: w.id, playerId: a.playerId, eventType: "HazardDamage", payload: { sectorNumber: 0 } });

    const summary = await a.caller.utilities.awaySummary({ since });
    expect(summary.eventCounts.HazardDamage).toBe(1);
    expect(summary.eventCounts.PlanetClaimed).toBeUndefined(); // public rows never count as "yours"
    // Auto-collect: nothing is ever "ready to collect"; a fresh claim has room.
    expect(summary.planetsReadyToCollect).toEqual([]);
    expect(summary.planetsStorageFull).toEqual([]);
    // Fill storage to the cap → the planet is named (its next cycle is lost).
    const [pl] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    await db.update(planets).set({ storage: { fuel: pl!.storageCap, organics: 0, equipment: 0 } }).where(eq(planets.id, w.planet.id));
    const full = await a.caller.utilities.awaySummary({ since });
    expect(full.planetsStorageFull.map((p: { id: string }) => p.id)).toEqual([w.planet.id]);
    expect(summary.turns).toBeGreaterThan(0);
  });
});
