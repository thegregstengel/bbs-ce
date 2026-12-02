/**
 * Goals & streaks (missions spec §4) — progress rides the events dispatcher
 * (one action stream, two consumers); streak days ride the playerProcedure
 * middleware; claims pay into the ACTIVE enrollment.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  creditLedgerDaily,
  epicRecommissions,
  galaxies,
  outboxEvents,
  playerGoals,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  streaks,
  users,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_STREAKS_CONFIG,
  initialPortStock,
  storedCeilingsFor,
  normalizeTech,
  utcDay,
  xpForLegendRank,
  xpForLevel,
} from "@bbs/domain";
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

async function goalWorld() {
  const id = `goal-test-${randomUUID().slice(0, 8)}`;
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
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Goal Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, portId: port!.id };
}

async function enroll(galaxyId: string) {
  const uid = `goal-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Goal ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "goal-tests");
  await seedShipCatalog(db, "goal-tests");
  await seedProgressionConfig(db, "goal-tests");
});

describe("goals (season-scoped ladders)", () => {
  it("actions advance goals through the shared dispatcher; tier claims pay once; titles hit the trophy case", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);

    // Buying cargo advances 'cargo-mover' (quantity action: units).
    await a.caller.trade.buy({ portId: w.portId, commodity: "fuel", units: 20 });
    let list = await a.caller.goals.list();
    const mover = list.goals.find((g) => g.id === "cargo-mover")!;
    expect(mover.progress).toBe(20);
    expect(mover.tiers.find((t) => t.name === "Bronze")!.completed).toBe(false);

    // Push over the Bronze threshold (100) with direct progress.
    await db
      .update(playerGoals)
      .set({ progress: 150 })
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "cargo-mover")));

    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const claim = await a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });
    expect(claim.player.credits).toBe(before.credits + 2_000);
    await expect(a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Gold" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Gold pays a title into season cosmetics AND the lifetime trophy case.
    await db
      .update(playerGoals)
      .set({ progress: 2_500 })
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "cargo-mover")));
    await a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Gold" });
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(((row!.cosmetics as Record<string, string[]>).titles ?? [])).toContain("Long Hauler");
    const [account] = await db.select().from(users).where(eq(users.id, a.uid));
    const awards = ((account!.lifetimeStats as Record<string, unknown>).awards ?? []) as Array<{ label?: string }>;
    expect(awards.some((x) => x.label === "Long Hauler")).toBe(true);
  });

  it("claimTier locks players BEFORE player_goals — no deadlock against a concurrent goal-advancing action", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);
    await db
      .insert(playerGoals)
      .values({ playerId: a.playerId, goalId: "cargo-mover", progress: 150 })
      .onConflictDoUpdate({ target: [playerGoals.playerId, playerGoals.goalId], set: { progress: 150 } });

    // A goal-advancing action's shape: lock the player row, then (later)
    // upsert player_goals. Hold the player lock while claimTier starts.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let signalLocked!: () => void;
    const holding = new Promise<void>((r) => (signalLocked = r));
    const action = db.transaction(async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
      await tx.select().from(players).where(eq(players.id, a.playerId)).for("update");
      signalLocked();
      await gate;
      await tx
        .insert(playerGoals)
        .values({ playerId: a.playerId, goalId: "cargo-mover", progress: 1 })
        .onConflictDoUpdate({ target: [playerGoals.playerId, playerGoals.goalId], set: { progress: 151 } });
    });
    await holding;
    const claim = a.caller.goals.claimTier({ goalId: "cargo-mover", tier: "Bronze" });
    // Let claimTier reach its locks. Old order: it held the goal row and
    // waited on players, so the action's upsert below deadlocked (40P01).
    await new Promise((r) => setTimeout(r, 400));
    release();
    await expect(action).resolves.toBeUndefined();
    await expect(claim).resolves.toBeTruthy();
    const [goalRow] = await db
      .select()
      .from(playerGoals)
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "cargo-mover")));
    expect(goalRow!.progress).toBe(151);
    expect(goalRow!.tiersClaimed).toContain("Bronze");
  });

  it("bank.deposit advances 'banker' by the deposited amount (quantity action: bank_deposit)", async () => {
    const w = await goalWorld();
    // Banking is a port service — the standard port doesn't bank, a stardock does.
    await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 0, name: "Vault", archetype: "stardock" });
    const a = await enroll(w.id);

    // The bug: nothing anywhere dispatched bank_deposit, so 'Made of Money'
    // was unearnable — deposits moved credits but the ladder never moved.
    await a.caller.bank.deposit({ amount: 12_345 });
    const [goal] = await db
      .select()
      .from(playerGoals)
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "banker")));
    expect(goal, "a deposit must create the banker progress row").toBeDefined();
    expect(goal!.progress).toBe(12_345);

    // Deposits accumulate; withdrawals ride their own action, not a rollback.
    await a.caller.bank.deposit({ amount: 655 });
    const [after] = await db
      .select()
      .from(playerGoals)
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "banker")));
    expect(after!.progress).toBe(13_000);

    // The transfer itself still holds: wallet down, vault up.
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(row!.bankCredits).toBe(13_000);
    expect(row!.credits).toBe(500_000 - 13_000);

    // The guarded WHERE still rejects overdrafts — atomically, no dispatch.
    await expect(a.caller.bank.deposit({ amount: 10_000_000 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [unchanged] = await db
      .select()
      .from(playerGoals)
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "banker")));
    expect(unchanged!.progress).toBe(13_000);
  });
});

describe("epic commissions (grant-only hulls, once per season)", () => {
  it("claim gates on LIVE requirements, grants the hull INACTIVE exactly once, and announces on the public feed", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);

    // Fresh players see all six ladders, none claimable.
    let list = await a.caller.goals.list();
    expect(list.epicGoals).toHaveLength(6);
    const merchant = list.epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(merchant.claimable).toBe(false);
    expect(merchant.ship).toMatchObject({ classKey: "golden_ledger", name: "The Golden Ledger", tier: 5 });
    await expect(a.caller.goals.claimEpic({ goalId: "epic-merchant-empire" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(a.caller.goals.claimEpic({ goalId: "no-such-epic" })).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Meet the ladder: 4,000 trade legs AND 3,000 guild standing.
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    await db
      .update(players)
      .set({
        stats: { ...(row!.stats as Record<string, number>), tradesCompleted: 4_000 },
        standing: { guild: 3_000 },
      })
      .where(eq(players.id, a.playerId));

    list = await a.caller.goals.list();
    expect(list.epicGoals.find((g) => g.id === "epic-merchant-empire")!.claimable).toBe(true);

    const claim = await a.caller.goals.claimEpic({ goalId: "epic-merchant-empire" });
    expect(claim.ship.classKey).toBe("golden_ledger");
    expect(claim.ship.active).toBe(false); // lands in the garage like a pool claim

    // Garage received the hull, inactive; the active ship is unchanged.
    const garage = await a.caller.ship.garage();
    const ledger = garage.ships.find((s) => s.classKey === "golden_ledger")!;
    expect(ledger.active).toBe(false);
    expect(garage.ships.filter((s) => s.active)).toHaveLength(1);
    // The +20% cargo signature rides the effective-max path (360 base + 72).
    expect(ledger.maxStats.holds).toBe(432);

    // Public feed story (galaxy-wide row, not a private channel entry).
    const feedRows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "PlayerCommissioned")));
    expect(feedRows).toHaveLength(1);
    expect(feedRows[0]!.playerId).toBeNull();
    expect(feedRows[0]!.payload).toMatchObject({ shipName: "The Golden Ledger", classKey: "golden_ledger" });

    // Exactly once per player per season.
    await expect(a.caller.goals.claimEpic({ goalId: "epic-merchant-empire" })).rejects.toMatchObject({ code: "CONFLICT" });
    list = await a.caller.goals.list();
    expect(list.epicGoals.find((g) => g.id === "epic-merchant-empire")!.claimed).toBe(true);
    expect((await db.select().from(ships).where(eq(ships.playerId, a.playerId))).filter((s) => s.classKey === "golden_ledger")).toHaveLength(1);
  });

  it("the exploration ladder computes its threshold from THIS galaxy's sectorCount", async () => {
    const w = await goalWorld(); // sectorCount 2 → ceil(0.8 × 2) = 2
    const a = await enroll(w.id);
    let list = await a.caller.goals.list();
    const explore = list.epicGoals.find((g) => g.id === "epic-exploration")!;
    expect(explore.requirements[0]).toMatchObject({ target: 2 });

    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    await db
      .update(players)
      .set({ stats: { ...(row!.stats as Record<string, number>), sectorsExplored: 2 } })
      .where(eq(players.id, a.playerId));
    const claim = await a.caller.goals.claimEpic({ goalId: "epic-exploration" });
    expect(claim.ship.classKey).toBe("cartographers_dream");
  });

  it("the smuggling ladder demands volume AND a spotless record — one bust locks it out", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    await db
      .update(players)
      .set({ stats: { ...(row!.stats as Record<string, number>), contrabandSold: 999_999, contrabandBusts: 1 } })
      .where(eq(players.id, a.playerId));
    let list = await a.caller.goals.list();
    const smuggling = list.epicGoals.find((g) => g.id === "epic-smuggling")!;
    expect(smuggling.claimable).toBe(false);
    await expect(a.caller.goals.claimEpic({ goalId: "epic-smuggling" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Zero contraband sale busts"),
    });
  });

  it("the shipyard browser teases epic hulls at the BOTTOM as ??? silhouettes until someone is commissioned", async () => {
    const w = await goalWorld();
    await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 0, name: "Dock", archetype: "stardock" });
    const a = await enroll(w.id);

    let yard = await a.caller.ship.shipyard();
    const epicRows = yard.hulls.filter((h) => h.epic);
    expect(epicRows).toHaveLength(6);
    expect(yard.hulls.slice(-6).every((h) => h.epic)).toBe(true); // always last
    for (const r of epicRows) {
      expect(r.revealed).toBe(false);
      expect(r.name).toBe("???"); // redacted server-side
      expect(r.cost).toBe(0);
      expect(r.canPurchase).toBe(false);
    }
    // Unbuyable even by key (grant-only).
    await expect(a.caller.ship.buy({ classKey: "the_warrant" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Commission one — that hull (and only it) reveals galaxy-wide, even to others.
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    await db
      .update(players)
      .set({
        stats: { ...(row!.stats as Record<string, number>), bountiesCollected: 100, totalBountyCreditsEarned: 1_000_000 },
      })
      .where(eq(players.id, a.playerId));
    await a.caller.goals.claimEpic({ goalId: "epic-bounty-hunting" });

    const b = await enroll(w.id);
    yard = await b.caller.ship.shipyard();
    const warrant = yard.hulls.find((h) => h.key === "the_warrant")!;
    expect(warrant.revealed).toBe(true);
    expect(warrant.name).toBe("The Warrant");
    expect(warrant.canPurchase).toBe(false);
    expect(yard.hulls.filter((h) => h.epic && !h.revealed)).toHaveLength(5);
  });
});

describe("#383 epics ascend with their owner + re-commission after loss", () => {
  const P = DEFAULT_PROGRESSION_CONFIG;
  const xpAt = (level: number) => Math.ceil(xpForLevel(level, P.curve));
  const catalogRow = (key: string) => DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === key)!;

  /** Meet the merchant ladder (4,000 trade legs + 3,000 guild) at `xp`. */
  async function merchantReady(playerId: string, xp: number, level: number) {
    const [row] = await db.select().from(players).where(eq(players.id, playerId));
    await db
      .update(players)
      .set({ stats: { ...(row!.stats as Record<string, number>), tradesCompleted: 4_000 }, standing: { guild: 3_000 }, xp, level })
      .where(eq(players.id, playerId));
  }

  it("a captain already past L85 is commissioned straight into the T6 row; the card names the next gate", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);
    await merchantReady(a.playerId, xpAt(90), 90);

    const before = (await a.caller.goals.list()).epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(before.ship).toMatchObject({ tier: 6, nextTier: { tier: 7, unlock: "Legend 5" } });
    expect(before).toMatchObject({ owned: false, lost: false, recommission: { available: false, fee: 250_000 } });

    const claim = await a.caller.goals.claimEpic({ goalId: "epic-merchant-empire" });
    expect(claim.ship.classKey).toBe("golden_ledger_t6");
    const [ship] = await db.select().from(ships).where(eq(ships.id, claim.ship.id));
    expect(ship!.holds).toBe(540); // the T6 trading line ×1.125
    const garage = await a.caller.ship.garage();
    const ledger = garage.ships.find((s) => s.id === claim.ship.id)!;
    expect(ledger).toMatchObject({ tier: 6, className: "The Golden Ledger" });
    expect(ledger.maxStats.holds).toBe(540 + Math.floor(540 * 0.2));

    const after = (await a.caller.goals.list()).epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(after).toMatchObject({ claimed: true, owned: true, lost: false, ship: { tier: 6 } });
  });

  it("an epic ascends on its owner's first action past the gate — rungs kept, damage carried", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);
    await merchantReady(a.playerId, xpAt(84), 84);
    const claim = await a.caller.goals.claimEpic({ goalId: "epic-merchant-empire" });
    expect(claim.ship.classKey).toBe("golden_ledger"); // T5 at L84

    // Two holds rungs bought, shields 100 down.
    const upgrades = { holdTier: 2, shieldTier: 1 };
    const t5 = storedCeilingsFor(catalogRow("golden_ledger"), normalizeTech(upgrades));
    await db
      .update(ships)
      .set({ upgrades, holds: t5.holds, shields: t5.shields - 100 })
      .where(eq(ships.id, claim.ship.id));

    // An action at L84 does nothing to it.
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    let [ship] = await db.select().from(ships).where(eq(ships.id, claim.ship.id));
    expect(ship!.classKey).toBe("golden_ledger");

    // Cross L85; the next mutation ascends it.
    await db.update(players).set({ xp: xpAt(85), level: 85 }).where(eq(players.id, a.playerId));
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    [ship] = await db.select().from(ships).where(eq(ships.id, claim.ship.id));
    const t6 = storedCeilingsFor(catalogRow("golden_ledger_t6"), normalizeTech(upgrades));
    expect(ship!.classKey).toBe("golden_ledger_t6");
    expect(ship!.upgrades).toMatchObject(upgrades);
    expect(ship!.holds).toBe(t6.holds);
    expect(ship!.shields).toBe(t6.shields - 100);

    // Legend 5 → T7 on the next action; idempotent after that.
    await db.update(players).set({ xp: Math.ceil(xpForLegendRank(5, P)!), level: 100 }).where(eq(players.id, a.playerId));
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    [ship] = await db.select().from(ships).where(eq(ships.id, claim.ship.id));
    expect(ship!.classKey).toBe("golden_ledger_t7");
    expect(ship!.holds).toBe(storedCeilingsFor(catalogRow("golden_ledger_t7"), normalizeTech(upgrades)).holds);
  });

  it("a destroyed epic can be re-commissioned once per season for 250k — a ledger sink", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);
    await merchantReady(a.playerId, xpAt(10), 10);

    // Not claimed yet → nothing to rebuild.
    await expect(a.caller.goals.recommissionEpic({ goalId: "epic-merchant-empire" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const claim = await a.caller.goals.claimEpic({ goalId: "epic-merchant-empire" });
    // Still held → no rebuild.
    await expect(a.caller.goals.recommissionEpic({ goalId: "epic-merchant-empire" })).rejects.toMatchObject({ code: "CONFLICT" });

    // Destroyed (destruction deletes the row).
    await db.delete(ships).where(eq(ships.id, claim.ship.id));
    let card = (await a.caller.goals.list()).epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(card).toMatchObject({ claimed: true, claimable: false, owned: false, lost: true, recommission: { available: true, usedThisSeason: false } });

    // Too poor → refused, nothing recorded.
    await db.update(players).set({ credits: 249_999 }).where(eq(players.id, a.playerId));
    await expect(a.caller.goals.recommissionEpic({ goalId: "epic-merchant-empire" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.select().from(epicRecommissions).where(eq(epicRecommissions.playerId, a.playerId))).toHaveLength(0);

    await db.update(players).set({ credits: 300_000 }).where(eq(players.id, a.playerId));
    const rebuilt = await a.caller.goals.recommissionEpic({ goalId: "epic-merchant-empire" });
    expect(rebuilt).toMatchObject({ fee: 250_000, ship: { classKey: "golden_ledger", tier: 5, active: false } });
    const [p] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(p!.credits).toBe(50_000);
    const [sink] = await db
      .select()
      .from(creditLedgerDaily)
      .where(and(eq(creditLedgerDaily.galaxyId, w.id), eq(creditLedgerDaily.category, "epic_recommission")));
    expect(sink).toMatchObject({ kind: "sink", amount: 250_000 });

    card = (await a.caller.goals.list()).epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(card).toMatchObject({ owned: true, lost: false, recommission: { available: false, usedThisSeason: true } });

    // Lost AGAIN: the season's one rebuild is spent — the DB index refuses.
    await db.delete(ships).where(eq(ships.id, rebuilt.ship.id));
    await db.update(players).set({ credits: 1_000_000 }).where(eq(players.id, a.playerId));
    await expect(a.caller.goals.recommissionEpic({ goalId: "epic-merchant-empire" })).rejects.toMatchObject({ code: "CONFLICT" });
    card = (await a.caller.goals.list()).epicGoals.find((g) => g.id === "epic-merchant-empire")!;
    expect(card).toMatchObject({ lost: true, recommission: { available: false, usedThisSeason: true } });
    const [rich] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(rich!.credits).toBe(1_000_000);
    await expect(
      db.insert(epicRecommissions).values({ galaxyId: w.id, playerId: a.playerId, goalId: "epic-merchant-empire", shipClassKey: "golden_ledger", fee: 250_000 })
    ).rejects.toThrow();
  });
});

describe("streaks (account-level presence)", () => {
  it("a turn-spending action counts today once; milestone claims pay and re-claims reject", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);

    // Two moves in one day = one streak day.
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    let status = await a.caller.streaks.status();
    expect(status.count).toBe(1);
    expect(status.todayCounted).toBe(true);
    expect(status.milestones.find((m) => m.day === 3)!.reached).toBe(false);

    // Claim below the milestone rejects.
    await expect(a.caller.streaks.claim({ day: 3 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Harness: reach day 7, claim pays credits + xp + capped turns.
    await db
      .update(streaks)
      .set({ current: 7, longest: 7, lastActionDay: utcDay(new Date()) })
      .where(eq(streaks.userId, a.uid));
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const milestone = DEFAULT_STREAKS_CONFIG.milestones.find((m) => m.day === 7)!;
    const claim = await a.caller.streaks.claim({ day: 7 });
    expect(claim.player.credits).toBe(before.credits + milestone.credits);
    expect(claim.player.turns).toBeLessThanOrEqual(250);
    expect(claim.player.seasonStats.streakMilestonesHit).toBe(1);
    await expect(a.caller.streaks.claim({ day: 7 })).rejects.toMatchObject({ code: "CONFLICT" });

    // Day 3 (already passed) is still claimable — milestones are independent.
    const day3 = await a.caller.streaks.claim({ day: 3 });
    expect(day3.granted.credits).toBe(1_000);
    expect(day3.player.seasonStats.streakMilestonesHit).toBe(2);
  });

  /**
   * v2 evaluates streaks lazily on turn-spend (v1 swept nightly), so the
   * stored row goes stale the moment a player stops playing. Both read paths
   * age it before answering — otherwise a lapsed player claims a milestone
   * their streak no longer supports.
   */
  describe("a lapsed streak", () => {
    /** Backdate the row: `current` days, last action `daysAgo` days ago. */
    async function backdate(uid: string, current: number, daysAgo: number, graceUsed = true) {
      const day = utcDay(new Date(Date.now() - daysAgo * 86_400_000));
      await db
        .update(streaks)
        .set({ current, longest: Math.max(current, 9), lastActionDay: day, graceUsed })
        .where(eq(streaks.userId, uid));
    }

    it("reads as zero and cannot fund a claim", async () => {
      const w = await goalWorld();
      const a = await enroll(w.id);
      await a.caller.nav.move({ fromSector: 0, toSector: 1 }); // creates the row
      await backdate(a.uid, 7, 5);

      const status = await a.caller.streaks.status();
      expect(status.count).toBe(0);
      expect(status.todayCounted).toBe(false);
      expect(status.best).toBe(9); // the personal best survives
      expect(status.milestones.find((m) => m.day === 7)!.reached).toBe(false);

      await expect(a.caller.streaks.claim({ day: 7 })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining("lapsed"),
      });
      // Read-side only: the stored row is still the write path's to reset,
      // so `advanceStreak`'s "a reset clears claimed milestones" rule holds.
      const [row] = await db.select().from(streaks).where(eq(streaks.userId, a.uid));
      expect(row!.current).toBe(7);
    });

    it("does not punish a player who is still inside their grace window", async () => {
      const w = await goalWorld();
      const a = await enroll(w.id);
      await a.caller.nav.move({ fromSector: 0, toSector: 1 });
      // Acted 2 days ago (one missed day) with grace unspent — still alive.
      await backdate(a.uid, 7, 2, false);

      const status = await a.caller.streaks.status();
      expect(status.count).toBe(7);
      const claim = await a.caller.streaks.claim({ day: 7 });
      expect(claim.granted.credits).toBe(DEFAULT_STREAKS_CONFIG.milestones.find((m) => m.day === 7)!.credits);
    });

    it("does not reset a player who legitimately spent turns today", async () => {
      const w = await goalWorld();
      const a = await enroll(w.id);
      await a.caller.nav.move({ fromSector: 0, toSector: 1 });
      await db
        .update(streaks)
        .set({ current: 7, longest: 7, lastActionDay: utcDay(new Date()), graceUsed: true })
        .where(eq(streaks.userId, a.uid));

      const status = await a.caller.streaks.status();
      expect(status.count).toBe(7);
      expect(status.todayCounted).toBe(true);
      await expect(a.caller.streaks.claim({ day: 7 })).resolves.toBeTruthy();
    });

    it("does not advance a streak just because someone opened the screen", async () => {
      const w = await goalWorld();
      const a = await enroll(w.id);
      await a.caller.nav.move({ fromSector: 0, toSector: 1 });
      await backdate(a.uid, 6, 1, false); // acted yesterday, nothing today

      const status = await a.caller.streaks.status();
      expect(status.count).toBe(6); // NOT 7 — today isn't earned yet
      expect(status.todayCounted).toBe(false);
      await expect(a.caller.streaks.claim({ day: 7 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    });
  });

  it("queries never touch the streak; only turn-spending mutations do", async () => {
    const w = await goalWorld();
    const a = await enroll(w.id);
    await a.caller.player.me();
    await a.caller.goals.list();
    const [row] = await db.select().from(streaks).where(eq(streaks.userId, a.uid));
    expect(row).toBeUndefined(); // joinSeason isn't turn-spending either
  });
});
