/** Trading posts — build, stock, passive sales, collection, robbery. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedPlanetConfig,
  seedShipCatalog,
  tradingPosts,
  type Db,
} from "@bbs/db";
import {
  awardXp,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PLANET_CONFIG,
  structureBuildXp,
  tradingPostAnchor,
  tradingPostRestockConfig,
} from "@bbs/domain";
import { getProgressionConfig, getXpMultiplier, runTradingPostRestock, runTradingPostSales, TRADING_POST } from "@bbs/jobs";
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

async function tpWorld() {
  const id = `tp-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "TP World", planetType: "terran" }).returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, opts: { credits?: number; alignment?: number } = {}) {
  const uid = `tp-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Tp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: opts.credits ?? 500_000, alignment: opts.alignment ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "tp-tests");
  await seedShipCatalog(db, "tp-tests");
  await seedPlanetConfig(db, "tp-tests");
});

describe("the full trading post loop", () => {
  it("build → refill from storage → tick sells at 0.9× anchor → collect; one per planet, upgrades raise throughput", async () => {
    const w = await tpWorld();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });

    const xp0 = (await db.select().from(players).where(eq(players.id, owner.playerId)))[0]!.xp;
    const built = await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    expect(built.player.credits).toBe(500_000 - 150_000 - 75_000);
    // #585: build awards planets XP (trading_post L1).
    const progression = await getProgressionConfig(db, w.id);
    const multiplier = await getXpMultiplier(db, w.id);
    const buildXp = awardXp(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 1), "planets", progression, multiplier);
    expect((await db.select().from(players).where(eq(players.id, owner.playerId)))[0]!.xp).toBe(xp0 + buildXp);
    await expect(owner.caller.tradingPosts.build({ planetId: w.planet.id })).rejects.toMatchObject({ code: "CONFLICT" });

    // Stock the planet, refill the post.
    await db.update(planets).set({ storage: { organics: 100, fuel: 0, equipment: 0 } }).where(eq(planets.id, w.planet.id));
    const refilled = await owner.caller.tradingPosts.refill({ planetId: w.planet.id, commodity: "organics", units: 60 });
    expect(refilled.stock.organics).toBe(60);
    await expect(
      owner.caller.tradingPosts.refill({ planetId: w.planet.id, commodity: "organics", units: 500 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Tick: level 1 sells 20 units at 0.9 × best organics anchor.
    await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    const anchor = tradingPostAnchor(DEFAULT_MARKET_CATALOG, "organics");
    const expected = Math.floor(20 * anchor * TRADING_POST.priceFactor);
    expect(post!.accruedCredits).toBe(expected);
    expect((post!.stock as Record<string, number>).organics).toBe(40);

    // Upgrade doubles throughput next tick — and awards L2 XP (#585).
    const xp1 = (await db.select().from(players).where(eq(players.id, owner.playerId)))[0]!.xp;
    const up = await owner.caller.tradingPosts.upgrade({ planetId: w.planet.id });
    expect(up).toMatchObject({ level: 2, cost: 50_000 });
    const upgradeXp = awardXp(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 2), "planets", progression, multiplier);
    expect((await db.select().from(players).where(eq(players.id, owner.playerId)))[0]!.xp).toBe(xp1 + upgradeXp);
    await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
    const [post2] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect((post2!.stock as Record<string, number>).organics).toBe(0); // 40 sold under the 40-unit budget

    // v2.0.7 #4: planets.info carries the post's stock for everyone and the
    // till for the OWNER only — the mobile manage tab reads these.
    const infoOwner = await owner.caller.planets.info({ planetId: w.planet.id });
    expect(infoOwner.tradingPost).toMatchObject({ level: 2, stock: { organics: 0 } });
    expect(infoOwner.tradingPost!.accruedCredits).toBe(post2!.accruedCredits);
    const stranger = await enroll(w.id);
    const infoStranger = await stranger.caller.planets.info({ planetId: w.planet.id });
    expect(infoStranger.tradingPost!.stock).toEqual(post2!.stock);
    expect(infoStranger.tradingPost!.accruedCredits).toBeNull();

    // Collect the till.
    const collected = await owner.caller.tradingPosts.collect({ planetId: w.planet.id });
    expect(collected.collected).toBe(post2!.accruedCredits);
    const [drained] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect(drained!.accruedCredits).toBe(0);
  });

  it("robbery: criminals only, half the till, grudge bounty posted, owner notified", async () => {
    const w = await tpWorld();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    await db.update(tradingPosts).set({ accruedCredits: 10_000, level: 2 }).where(eq(tradingPosts.planetId, w.planet.id));

    const lawful = await enroll(w.id, { alignment: 0 });
    await expect(lawful.caller.tradingPosts.rob({ planetId: w.planet.id })).rejects.toMatchObject({
      message: expect.stringContaining("reputation"),
    });

    const rogue = await enroll(w.id, { alignment: -600 });
    const heist = await rogue.caller.tradingPosts.rob({ planetId: w.planet.id });
    expect(heist.loot).toBe(5_000);
    expect(heist.bounty).toBe(1_500); // 750 × level 2
    expect(heist.player.alignment).toBe(-602);
    const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
    expect(post!.accruedCredits).toBe(5_000);
    const heads = await db.select().from(bounties).where(eq(bounties.targetPlayerId, rogue.playerId));
    expect(heads.some((b) => b.source === "system" && b.amount === 1_500)).toBe(true);

    // Audit: the owner's report names the robber by ID, not only by a handle
    // that can be renamed (and, after they leave, re-registered by someone else).
    const [thief] = await db.select().from(players).where(eq(players.id, rogue.playerId));
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, w.id));
    const robbed = events.find((e) => e.eventType === "TradingPostRobbed");
    expect(robbed?.playerId).toBe(owner.playerId); // private report to the owner
    expect(robbed?.payload).toMatchObject({ robberPlayerId: rogue.playerId, robberHandle: thief!.handle });
  });

  /**
   * v2.0.13 (gap #6): the robbery had no reachable entry point — the client's
   * only "Rob Trading Post" button was port-scoped, and v2 has no
   * trading_post PORT archetype at all. planets.info now carries the gating
   * so the PLANET screen renders an honest control.
   */
  describe("planets.info robRules — what the planet screen renders", () => {
    it("tells a co-located criminal they may rob, and quotes the share and the alignment hit", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });

      const rogue = await enroll(w.id, { alignment: -600 });
      const info = await rogue.caller.planets.info({ planetId: w.planet.id });
      expect(info.tradingPostRobRules).toEqual({
        canRob: true,
        blockedReason: null,
        alignmentGate: TRADING_POST.robAlignmentGate,
        share: TRADING_POST.robShare,
        alignmentDelta: TRADING_POST.robAlignDelta,
      });
      // The till itself stays owner-only — the control must not leak it.
      expect(info.tradingPost?.accruedCredits).toBeNull();
    });

    it("names the ONE thing blocking: no post, your own planet, wrong sector, or too lawful", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });

      const rogue = await enroll(w.id, { alignment: -600 });
      // No post yet.
      expect((await rogue.caller.planets.info({ planetId: w.planet.id })).tradingPostRobRules).toMatchObject({
        canRob: false,
        blockedReason: expect.stringContaining("No trading post"),
      });

      await owner.caller.tradingPosts.build({ planetId: w.planet.id });

      // The owner cannot rob themselves.
      expect((await owner.caller.planets.info({ planetId: w.planet.id })).tradingPostRobRules).toMatchObject({
        canRob: false,
        blockedReason: expect.stringContaining("yourself"),
      });

      // Too lawful.
      const lawful = await enroll(w.id, { alignment: 0 });
      expect((await lawful.caller.planets.info({ planetId: w.planet.id })).tradingPostRobRules).toMatchObject({
        canRob: false,
        blockedReason: expect.stringContaining("alignment"),
      });

      // Right record, wrong sector.
      await db.update(players).set({ sectorNumber: 7 }).where(eq(players.id, rogue.playerId));
      expect((await rogue.caller.planets.info({ planetId: w.planet.id })).tradingPostRobRules).toMatchObject({
        canRob: false,
        blockedReason: expect.stringContaining("sector"),
      });
      // And the mutation agrees with the readout — no button lies.
      await expect(rogue.caller.tradingPosts.rob({ planetId: w.planet.id })).rejects.toMatchObject({
        message: expect.stringContaining("nearby"),
      });
    });
  });

  /**
   * Gap #41: v1 restocked posts from planet storage on the cycle; the v2 port
   * shipped only the sale pass, so a post drained in a few ticks and then sat
   * idle until the owner flew out and refilled it by hand.
   */
  describe("auto-restock on the tick (gap #41)", () => {
    it("pulls from planet storage before the sale pass, so a stocked planet never idles", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });
      await db
        .update(planets)
        .set({ storage: { organics: 500, fuel: 0, equipment: 0 } })
        .where(eq(planets.id, w.planet.id));

      const cfg = tradingPostRestockConfig({});
      // Level 1: the tick draws unitsPerLevelPerTick from storage...
      await runTradingPostRestock(db, w.id, cfg);
      const [stocked] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
      expect((stocked!.stock as Record<string, number>).organics).toBe(cfg.unitsPerLevelPerTick);
      const [drained] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
      expect((drained!.storage as Record<string, number>).organics).toBe(500 - cfg.unitsPerLevelPerTick);

      // ...and the sale pass clears exactly what arrived, so the post never
      // idles and the credit CEILING is unchanged from a hand-refilled post.
      await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
      const [sold] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
      expect((sold!.stock as Record<string, number>).organics).toBe(0);
      expect(sold!.accruedCredits).toBeGreaterThan(0);
    });

    it("moves NOTHING new — restock is a transfer, so planet+post units are conserved", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });
      await db
        .update(planets)
        .set({ storage: { organics: 40, fuel: 30, equipment: 11 } })
        .where(eq(planets.id, w.planet.id));

      await runTradingPostRestock(db, w.id, tradingPostRestockConfig({}));
      const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
      const [planet] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
      const stock = post!.stock as Record<string, number>;
      const storage = planet!.storage as Record<string, number>;
      const total = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
      expect(total(stock) + total(storage)).toBe(81);
      // Budget respected exactly, and spread across every commodity held
      // rather than draining the alphabetically-first one.
      expect(total(stock)).toBe(20);
      expect(stock.organics).toBeGreaterThan(0);
      expect(stock.fuel).toBeGreaterThan(0);
      expect(stock.equipment).toBeGreaterThan(0);
    });

    it("respects the per-commodity shelf cap and scales both knobs by level", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });
      await db
        .update(planets)
        .set({ storage: { organics: 10_000, fuel: 0, equipment: 0 } })
        .where(eq(planets.id, w.planet.id));
      await db.update(tradingPosts).set({ level: 3 }).where(eq(tradingPosts.planetId, w.planet.id));

      const cfg = tradingPostRestockConfig({ tradingPost: { stockCapPerLevel: 25 } });
      await runTradingPostRestock(db, w.id, cfg);
      const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
      // Level 3 budget = 60, but the cap is 25 × 3 = 75 — budget binds first.
      expect((post!.stock as Record<string, number>).organics).toBe(60);

      // Two more ticks: the cap binds and the pass stops writing.
      await runTradingPostRestock(db, w.id, cfg);
      await runTradingPostRestock(db, w.id, cfg);
      const [capped] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
      expect((capped!.stock as Record<string, number>).organics).toBe(75);
      const idle = await runTradingPostRestock(db, w.id, cfg);
      expect(idle).toEqual({ posts: 0, units: 0 });
    });

    it("is off when the knob says so — the pre-#41 manual-only behaviour, exactly", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });
      await db.update(planets).set({ storage: { organics: 500 } }).where(eq(planets.id, w.planet.id));

      const off = await runTradingPostRestock(db, w.id, tradingPostRestockConfig({ tradingPost: { enabled: false } }));
      expect(off).toEqual({ posts: 0, units: 0 });
      const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, w.planet.id));
      expect(post!.stock).toEqual({});
    });

    it("skips ABANDONED posts — an unowned planet's post is not a free faucet", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });
      await db
        .update(planets)
        .set({ storage: { organics: 500 }, ownerPlayerId: null })
        .where(eq(planets.id, w.planet.id));

      const res = await runTradingPostRestock(db, w.id, tradingPostRestockConfig({}));
      expect(res).toEqual({ posts: 0, units: 0 });
    });

    it("puts the restock knobs on the wire so the planet screen can explain itself", async () => {
      const w = await tpWorld();
      const owner = await enroll(w.id);
      await owner.caller.planets.claim({ planetId: w.planet.id });
      await owner.caller.tradingPosts.build({ planetId: w.planet.id });
      const info = await owner.caller.planets.info({ planetId: w.planet.id });
      const cfg = tradingPostRestockConfig({});
      expect(info.tradingPostRules).toMatchObject({
        autoRestock: cfg.enabled,
        restockUnitsPerLevelPerTick: cfg.unitsPerLevelPerTick,
        stockCapPerLevel: cfg.stockCapPerLevel,
      });
    });
  });
});
