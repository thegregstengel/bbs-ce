/**
 * Meta-social — leaderboard categories (guide §14/§19), role perk sites
 * (spec §6), and the cosmetic-prestige doctrine across a season reset
 * (spec §5 / design guardrail: prestige is STRICTLY cosmetic — turns,
 * credits, and power never carry over).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedRolesConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_ROLES_CONFIG, initialPortStock, traderTaxReduction } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { collectBountiesOnWin } from "../repos/bounty.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** World with a Stardock in sector 0: bounty office + Federation registry. */
async function metaWorld() {
  const id = `meta-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Meta Stardock", archetype: "stardock" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, port: port! };
}

async function enroll(galaxyId: string, stats: Record<string, number> = {}) {
  const uid = `meta-uid-${randomUUID().slice(0, 16)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Meta ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 500_000, ...(Object.keys(stats).length ? { stats } : {}) })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "meta-tests");
  await seedShipCatalog(db, "meta-tests");
  await seedRolesConfig(db, "meta-tests");
});

describe("Most Wanted leaderboard (guide §14)", () => {
  it("ranks heads by summed ACTIVE bounties (all sources); clean records stay off the board", async () => {
    const w = await metaWorld();
    const poster = await enroll(w.id);
    const bigHead = await enroll(w.id);
    const smallHead = await enroll(w.id);

    // Player-posted bounty through the real path (office = the Stardock).
    await poster.caller.bounty.post({ targetPlayerId: bigHead.playerId, amount: 10_000 });
    // Faction heat lands directly (its own path is covered by bounty tests).
    await db.insert(bounties).values([
      { galaxyId: w.id, targetPlayerId: bigHead.playerId, source: "federation", amount: 5_000, expiresAt: null },
      { galaxyId: w.id, targetPlayerId: smallHead.playerId, source: "pirate_syndicate", amount: 2_000, expiresAt: null },
    ]);

    const board = await poster.caller.screens.leaderboard({ category: "mostWanted", limit: 10 });
    expect(board.players).toHaveLength(2); // the clean poster is absent entirely
    expect(board.players[0]).toMatchObject({ playerId: bigHead.playerId, score: 15_000, secondaryScore: 2 });
    expect(board.players[1]).toMatchObject({ playerId: smallHead.playerId, score: 2_000, secondaryScore: 1 });
  });
});

describe("Bounty Hunters leaderboard (guide §19)", () => {
  it("player payouts count at the win, faction claims at REDEMPTION; heads ride secondary", async () => {
    const w = await metaWorld();
    const poster = await enroll(w.id);
    const hunter = await enroll(w.id);
    const outlaw = await enroll(w.id);

    await poster.caller.bounty.post({ targetPlayerId: outlaw.playerId, amount: 10_000 });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "federation", amount: 4_000, expiresAt: null });

    // The PvP win (combat wiring is covered by combat tests — this drives the
    // same collection path the combat tx calls, then folds stats the same way).
    const [outlawRow] = await db.select().from(players).where(eq(players.id, outlaw.playerId));
    await db.transaction(async (tx) => {
      const collected = await collectBountiesOnWin(tx, {
        galaxyId: w.id,
        loserPlayerId: outlaw.playerId,
        loserHandle: outlawRow!.handle,
        winnerPlayerId: hunter.playerId,
        now: new Date(),
      });
      expect(collected).toMatchObject({ credits: 10_000, heads: 2 });
      expect(collected.claims).toHaveLength(1);
      const [hunterRow] = await tx.select().from(players).where(eq(players.id, hunter.playerId)).for("update");
      const stats = { ...(hunterRow!.stats as Record<string, number>) };
      stats.bountiesCollected = (stats.bountiesCollected ?? 0) + collected.heads;
      stats.totalBountyCreditsEarned = (stats.totalBountyCreditsEarned ?? 0) + collected.credits;
      await tx.update(players).set({ stats }).where(eq(players.id, hunter.playerId));
    });

    let board = await hunter.caller.screens.leaderboard({ category: "bountyHunter", limit: 10 });
    expect(board.players[0]).toMatchObject({ playerId: hunter.playerId, score: 10_000, secondaryScore: 2 });

    // Redeem the Federation claim in person at the Stardock registry (sector 0).
    const redeemed = await hunter.caller.bounty.redeemClaims({ faction: "federation" });
    expect(redeemed.paid).toBe(4_000);
    expect(redeemed.count).toBe(1);

    board = await hunter.caller.screens.leaderboard({ category: "bountyHunter", limit: 10 });
    expect(board.players[0]).toMatchObject({ playerId: hunter.playerId, score: 14_000, secondaryScore: 2 });

    // Redeeming twice pays nothing and counts nothing (no double-dipping).
    const again = await hunter.caller.bounty.redeemClaims({ faction: "federation" });
    expect(again.paid).toBe(0);
    board = await hunter.caller.screens.leaderboard({ category: "bountyHunter", limit: 10 });
    expect(board.players[0]!.score).toBe(14_000);
  });
});

describe("corps + missions categories", () => {
  it("corps rows carry their names; missions ranks by missionsCompleted", async () => {
    const w = await metaWorld();
    const leader = await enroll(w.id, { missionsCompleted: 7 });
    const rookie = await enroll(w.id, { missionsCompleted: 2 });
    await leader.caller.corps.create({ name: "Meta Syndicate" });

    const corpsBoard = await rookie.caller.screens.leaderboard({ category: "corps", limit: 10 });
    expect(corpsBoard.corps[0]).toMatchObject({ corpName: "Meta Syndicate", members: 1 });

    const missions = await rookie.caller.screens.leaderboard({ category: "missions", limit: 10 });
    expect(missions.players[0]).toMatchObject({ playerId: leader.playerId, score: 7 });
  });
});

describe("roles at their consumption sites (spec §6/§7.5)", () => {
  it("trader tier lowers the live quote-sheet tax rate by exactly the capped perk", async () => {
    const w = await metaWorld();
    const veteran = await enroll(w.id, { tradesCompleted: 300 }); // tier 5 → −2pp (capped)
    const rookie = await enroll(w.id);

    const veteranSheet = await veteran.caller.trade.port({ portId: w.port.id });
    const rookieSheet = await rookie.caller.trade.port({ portId: w.port.id });
    const expected = traderTaxReduction(DEFAULT_ROLES_CONFIG, { tradesCompleted: 300 });
    expect(expected).toBeCloseTo(0.02);
    expect(rookieSheet.port.taxRate - veteranSheet.port.taxRate).toBeCloseTo(expected);
  });

  it("public profiles show derived role tiers — display only, season-scoped", async () => {
    const w = await metaWorld();
    const ace = await enroll(w.id, { tradesCompleted: 40, kills: 30, contrabandSold: 25 });
    const viewer = await enroll(w.id);

    const profile = await viewer.caller.utilities.publicProfile({ playerId: ace.playerId });
    expect(profile.roles).toEqual(
      expect.arrayContaining([
        { branch: "trader", tier: 2 },
        { branch: "fighter", tier: 3 },
        { branch: "smuggler", tier: 1 },
      ])
    );
    expect(profile.roles.some((r: { branch: string }) => r.branch === "explorer")).toBe(false); // tier 0 hidden
  });
});

describe("the doctrine: prestige survives the reset, nothing else does (spec §5)", () => {
  it("lifetime stats + titles persist across leave/rejoin; credits, turns, stats, roles reset", async () => {
    const w1 = await metaWorld();
    const w2 = await metaWorld();
    const vet = await enroll(w1.id, { kills: 30, bountiesCollected: 12, tradesCompleted: 300 });

    await vet.caller.season.leave();

    // Account-level rollup (uid-keyed, not the per-galaxy player row).
    const [account] = await db.select().from(users).where(eq(users.id, vet.uid));
    const lifetime = account!.lifetimeStats as Record<string, number>;
    expect(lifetime.kills).toBe(30);
    expect(lifetime.bountiesCollected).toBe(12);
    expect(lifetime.creditsEarned).toBeGreaterThanOrEqual(500_000);
    expect(lifetime.seasonsPlayed).toBe(1);

    // Rejoin (a NEW galaxy — one season per galaxy per account).
    const { player: reborn } = await vet.caller.player.joinSeason({ seasonId: w2.id });
    const [freshRow] = await db.select().from(players).where(eq(players.id, reborn.id));
    expect(freshRow!.credits).toBeLessThan(500_000); // schema default, not carried
    expect(freshRow!.xp).toBe(0);
    expect(freshRow!.level).toBe(1);
    expect(freshRow!.stats).toEqual({}); // season stats — and therefore roles — reset

    // A same-galaxy twin joined fresh proves the reborn row IS the default row.
    const twinUid = `meta-uid-${randomUUID().slice(0, 16)}`;
    await db.insert(users).values({ id: twinUid, displayName: "Twin" }).onConflictDoNothing();
    const twin = await db
      .insert(players)
      .values({ userId: twinUid, galaxyId: w2.id, handle: `Twin${randomUUID().slice(0, 6)}` })
      .returning();
    expect(freshRow!.credits).toBe(twin[0]!.credits);
    expect(freshRow!.turns).toBe(twin[0]!.turns);

    // Prestige decorates the NEW season's profile from the ACCOUNT rollup…
    const viewer = await enroll(w2.id);
    const profile = await viewer.caller.utilities.publicProfile({ playerId: reborn.id });
    expect(profile.titles).toContain("Gunner"); // lifetime kills ≥ 25
    expect(profile.titles).toContain("Headhunter"); // lifetime bounties ≥ 10
    expect(profile.prestigeTier.name).not.toBe("Drifter");
    // …while everything mechanical starts over: season kills 0, roles empty.
    expect(profile.kills).toBe(0);
    expect(profile.roles).toEqual([]);
  });
});
