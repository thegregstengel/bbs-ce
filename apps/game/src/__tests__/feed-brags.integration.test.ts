/**
 * Progression brags (gap #25) — v1 posted a PUBLIC galaxy story for every
 * goal-tier claim, every streak milestone and every bounty collection. v2
 * shipped goals and streaks emitting nothing at all and made bounty
 * redemption a private row, so the feed never celebrated anyone.
 *
 * What these tests hold down:
 *   - each of the three reaches ANOTHER captain's feed (public lane means
 *     `playerId` null on the row — the visibility rule — and no `corpId` in
 *     the payload, which would confine it to one corp's lane in live.ts);
 *   - a claim-everything session does not wall the galaxy;
 *   - the bounty pair splits the way it was designed to: the receipt names
 *     the payout, the public headline never does.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bountyClaims,
  createDb,
  galaxies,
  outboxEvents,
  playerGoals,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  streaks,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, FEED_EVENT_TYPES, initialPortStock, utcDay } from "@bbs/domain";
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

/** Sector 0 carries a stardock — the Federation registry the hunter redeems at. */
async function bragWorld() {
  const id = `brag-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const stardock = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [dock] = await db
    .insert(ports)
    .values({ galaxyId: id, sectorNumber: 0, name: "Dock", archetype: "stardock" })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(stardock, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: dock!.id, ...r })));
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `brag-uid-${randomUUID().slice(0, 13)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Bg ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id, handle: player.handle };
}

async function publicRows(galaxyId: string, eventType: string) {
  return (await db
    .select()
    .from(outboxEvents)
    .where(and(eq(outboxEvents.galaxyId, galaxyId), eq(outboxEvents.eventType, eventType)))) as Array<{
    playerId: string | null;
    payload: Record<string, unknown>;
  }>;
}

/** Force a goal's progress so a tier can be claimed without grinding it. */
async function setProgress(playerId: string, goalId: string, progress: number) {
  await db
    .insert(playerGoals)
    .values({ playerId, goalId, progress, tiersClaimed: [] })
    .onConflictDoUpdate({ target: [playerGoals.playerId, playerGoals.goalId], set: { progress } });
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "brag-tests");
  await seedShipCatalog(db, "brag-tests");
  await seedProgressionConfig(db, "brag-tests");
});

describe("every brag is a curated public story", () => {
  it("all three types are in FEED_EVENT_TYPES, so the hydrate and the WS tail carry them", () => {
    expect(FEED_EVENT_TYPES).toContain("GoalTierClaimed");
    expect(FEED_EVENT_TYPES).toContain("StreakMilestoneReached");
    expect(FEED_EVENT_TYPES).toContain("BountyClaimsPaidOut");
  });
});

describe("goal tier claims", () => {
  it("reach another captain's feed, and never carry a corpId", async () => {
    const w = await bragWorld();
    const hero = await enroll(w.id);
    const bystander = await enroll(w.id);

    await setProgress(hero.playerId, "cargo-mover", 150);
    await hero.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });

    const rows = await publicRows(w.id, "GoalTierClaimed");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.playerId).toBeNull(); // public lane
    expect(rows[0]!.payload).toMatchObject({ handle: hero.handle, goalTitle: "Long Hauler", tier: "Bronze" });
    expect(rows[0]!.payload.corpId).toBeUndefined();

    // A completely uninvolved captain reads it.
    const feed = await bystander.caller.screens.feed({ limit: 50 });
    const seen = feed.events.find((e) => e.eventType === "GoalTierClaimed")!;
    expect(seen).toBeDefined();
    expect(seen.private).toBe(false);
    expect((seen.payload as { handle?: string }).handle).toBe(hero.handle);
  });

  /**
   * The volume problem: goal progress accrues while you play but is CLAIMED
   * in a burst. Bronze and Silver coalesce into one line; Gold is a capstone
   * and always posts, so a ladder's end is never swallowed by its start.
   */
  it("coalesce a claim-everything burst, but never swallow a Gold", async () => {
    const w = await bragWorld();
    const hero = await enroll(w.id);

    await setProgress(hero.playerId, "cargo-mover", 2_500); // clears all three tiers
    await hero.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });
    await hero.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Silver" });
    expect(await publicRows(w.id, "GoalTierClaimed")).toHaveLength(1);

    // A second ladder claimed in the same breath is still silent…
    await setProgress(hero.playerId, "pirate-scourge", 1_000);
    await hero.caller.goals.claimTier({ goalId: "pirate-scourge", tier: "Bronze" });
    expect(await publicRows(w.id, "GoalTierClaimed")).toHaveLength(1);

    // …and the Gold still gets its moment.
    await hero.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Gold" });
    const rows = await publicRows(w.id, "GoalTierClaimed");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.payload.tier)).toEqual(["Bronze", "Gold"]);
  });

  it("the window is per player — one captain's burst never silences another's", async () => {
    const w = await bragWorld();
    const one = await enroll(w.id);
    const two = await enroll(w.id);

    await setProgress(one.playerId, "cargo-mover", 150);
    await setProgress(two.playerId, "cargo-mover", 150);
    await one.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });
    await two.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });

    const rows = await publicRows(w.id, "GoalTierClaimed");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.payload.handle))).toEqual(new Set([one.handle, two.handle]));
  });
});

describe("streak milestones", () => {
  it("reach another captain's feed and coalesce a back-to-back catch-up", async () => {
    const w = await bragWorld();
    const hero = await enroll(w.id);
    const bystander = await enroll(w.id);

    // The row exists once any turn has been spent; the harness ages it.
    await hero.caller.nav.move({ fromSector: 0, toSector: 0 }).catch(() => {});
    await db
      .insert(streaks)
      .values({ userId: hero.uid, current: 7, longest: 7, lastActionDay: utcDay(new Date()), milestonesClaimed: [] })
      .onConflictDoUpdate({
        target: streaks.userId,
        set: { current: 7, longest: 7, lastActionDay: utcDay(new Date()), milestonesClaimed: [] },
      });

    await hero.caller.streaks.claim({ day: 7 });
    const rows = await publicRows(w.id, "StreakMilestoneReached");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.playerId).toBeNull();
    expect(rows[0]!.payload).toMatchObject({ handle: hero.handle, day: 7 });
    expect(rows[0]!.payload.corpId).toBeUndefined();

    // Claiming the day-3 milestone they never collected stays quiet.
    await hero.caller.streaks.claim({ day: 3 });
    expect(await publicRows(w.id, "StreakMilestoneReached")).toHaveLength(1);

    const feed = await bystander.caller.screens.feed({ limit: 50 });
    expect(feed.events.some((e) => e.eventType === "StreakMilestoneReached" && e.private === false)).toBe(true);
  });
});

describe("bounty redemption: a private receipt and a public headline", () => {
  it("pays the hunter privately with the number, and tells the galaxy without it", async () => {
    const w = await bragWorld();
    const hunter = await enroll(w.id);
    const bystander = await enroll(w.id);

    await db.insert(bountyClaims).values({
      galaxyId: w.id,
      hunterPlayerId: hunter.playerId,
      faction: "federation",
      amount: 12_345,
      sourcePlayerId: null,
      sourceHandle: "Some Outlaw",
    });
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, hunter.playerId));

    const paid = await hunter.caller.bounty.redeemClaims({ faction: "federation" });
    expect(paid).toMatchObject({ paid: 12_345, count: 1 });

    // The receipt: private lane, exact amount.
    const receipt = (await publicRows(w.id, "BountyClaimsRedeemed"))[0]!;
    expect(receipt.playerId).toBe(hunter.playerId);
    expect(receipt.payload).toMatchObject({ faction: "federation", amount: 12_345, count: 1 });

    // The headline: public lane, who + how many heads + which registry —
    // and NO credit figure. Exact wealth stays off the public wire.
    const headline = (await publicRows(w.id, "BountyClaimsPaidOut"))[0]!;
    expect(headline.playerId).toBeNull();
    expect(headline.payload).toMatchObject({ handle: hunter.handle, faction: "federation", count: 1 });
    expect(headline.payload.amount).toBeUndefined();
    expect(headline.payload.corpId).toBeUndefined();

    // Another captain reads the headline and NOT the receipt.
    const feed = await bystander.caller.screens.feed({ limit: 50 });
    expect(feed.events.some((e) => e.eventType === "BountyClaimsPaidOut")).toBe(true);
    expect(feed.events.some((e) => e.eventType === "BountyClaimsRedeemed")).toBe(false);
  });

  it("stays silent when there is nothing to redeem", async () => {
    const w = await bragWorld();
    const hunter = await enroll(w.id);
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, hunter.playerId));

    const nothing = await hunter.caller.bounty.redeemClaims({ faction: "federation" });
    expect(nothing).toMatchObject({ paid: 0, count: 0 });
    expect(await publicRows(w.id, "BountyClaimsPaidOut")).toHaveLength(0);
  });
});
