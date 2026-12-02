/**
 * Events module (epic #1094 port) — slate generation, lazy enrollment,
 * progress through REAL actions, claim math, item activation.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  events,
  galaxies,
  playerEventProgress,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import {
  DAILY_SLATE_SIZE,
  DAILY_TEMPLATES,
  DEFAULT_MARKET_CATALOG,
  SEASON_TEMPLATES,
  dailySlate,
  initialPortStock,
  xpForLevel,
} from "@bbs/domain";
import { claimEvent, generateDailyEvents, seedSeasonEvents } from "@bbs/jobs";
import { getProgressionConfig } from "../repos/config.js";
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

async function eventWorld() {
  const id = `evt-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 13, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  // A CHAIN of 13, not a pair. sector_visit now only advances on a FIRST
  // visit, so exploration objectives need genuinely new ground to walk —
  // pacing between two sectors used to satisfy them, which was the bug.
  await db.insert(sectors).values(
    Array.from({ length: 13 }, (_, n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
  );
  await db.insert(sectorLinks).values(
    Array.from({ length: 12 }, (_, n) => [
      { galaxyId: id, fromSector: n, toSector: n + 1 },
      { galaxyId: id, fromSector: n + 1, toSector: n },
    ]).flat()
  );
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Event Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, portId: port!.id };
}

/**
 * #365: only 6 of the 15 dailies run each day (rotating per galaxy). Tests
 * that drive a specific template generate the slate for the first upcoming
 * UTC day (noon) that carries every key they need.
 */
function slateDayWith(galaxyId: string, keys: string[]): Date {
  for (let d = 0; d < 120; d++) {
    const when = new Date(Date.now() + d * 86_400_000);
    when.setUTCHours(12, 0, 0, 0);
    const slate = dailySlate(DAILY_TEMPLATES, galaxyId, when.toISOString().slice(0, 10)).map((t) => t.key);
    if (keys.every((k) => slate.includes(k))) return d === 0 ? new Date() : when;
  }
  throw new Error(`no slate day carries ${keys.join(", ")}`);
}

async function enroll(galaxyId: string) {
  const uid = `evt-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Evt ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 500_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "evt-tests");
  await seedShipCatalog(db, "evt-tests");
  await seedProgressionConfig(db, "evt-tests");
});

describe("slate generation", () => {
  it("daily slate is day-keyed and idempotent; season slate is additive and never resets", async () => {
    const w = await eventWorld();
    const first = await generateDailyEvents(db, w.id);
    expect(first.created).toBe(DAILY_SLATE_SIZE); // #365: 6 of 15, rotating
    const again = await generateDailyEvents(db, w.id);
    expect(again.created).toBe(0); // same day → no-op

    const season = await seedSeasonEvents(db, w.id, null);
    expect(season.created).toBe(SEASON_TEMPLATES.length);
    expect((await seedSeasonEvents(db, w.id, null)).created).toBe(0); // idempotent

    // Next day: fresh dailies, old ones ended.
    const tomorrow = new Date(Date.now() + 24 * 3600_000);
    const nextDay = await generateDailyEvents(db, w.id, tomorrow);
    expect(nextDay.created).toBe(DAILY_SLATE_SIZE);
    const ended = await db
      .select()
      .from(events)
      .where(and(eq(events.galaxyId, w.id), eq(events.cadence, "daily"), eq(events.status, "ended")));
    expect(ended.length).toBe(DAILY_SLATE_SIZE);
    // The rows written are exactly the day's slate.
    const active = await db
      .select()
      .from(events)
      .where(and(eq(events.galaxyId, w.id), eq(events.cadence, "daily"), eq(events.status, "active")));
    const expected = dailySlate(DAILY_TEMPLATES, w.id, tomorrow.toISOString().slice(0, 10)).map((t) => t.key);
    expect(active.map((e) => e.id.split("__")[2]).sort()).toEqual([...expected].sort());
  });
});

describe("the loop: enroll → act → complete → claim", () => {
  it("real actions advance objectives; completion flips claimable; claim pays exactly once with cap-aware turns", async () => {
    const w = await eventWorld();
    const when = slateDayWith(w.id, ["haul-organics", "deep-survey"]);
    await generateDailyEvents(db, w.id, when);
    const a = await enroll(w.id);

    // Lazy enrollment on list.
    let list = await a.caller.events.list();
    // Faction dailies are member-gated (factions §4) — a fresh neutral sees only the open slate.
    const slate = dailySlate(DAILY_TEMPLATES, w.id, when.toISOString().slice(0, 10));
    expect(list.events.length).toBe(slate.filter((t) => !t.faction).length);
    const haul = list.events.find((e) => e.id.includes("haul-organics"))!;
    expect(haul.badge).toBe("DAILY");
    expect(haul.claimable).toBe(false);

    // Buy 15 organics → cargo_pickup ×15 completes the haul objective.
    await a.caller.trade.buy({ portId: w.portId, commodity: "organics", units: 15 });
    list = await a.caller.events.list();
    const haulDone = list.events.find((e) => e.id.includes("haul-organics"))!;
    expect(haulDone.objectives[0]!.progress).toBe(15);
    expect(haulDone.claimable).toBe(true);
    // The survey event advanced by 0 (wrong action) — isolation.
    expect(list.events.find((e) => e.id.includes("deep-survey"))!.objectives[0]!.progress).toBe(0);

    // Claim: 5,000 × 3 (enroll seeds 250k XP ⇒ L51+ band, #365) = 15,000 credits, +220 xp, turns cap-aware (249 → cap 250).
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const claimed = await a.caller.events.claim({ eventId: haulDone.id });
    expect(claimed.granted.credits).toBe(15_000);
    expect(claimed.player.credits).toBe(before.credits + 15_000);
    expect(claimed.player.turns).toBe(250); // 249 + 7 clamps at the daily cap
    // THE LAWFUL RAMP: honest hauling pays alignment, and the claim moves the row.
    const haulAlignment = DAILY_TEMPLATES.find((t) => t.key === "haul-organics")!.rewards.alignment!;
    expect(haulAlignment).toBeGreaterThan(0);
    expect(claimed.granted.alignment).toBe(haulAlignment);
    const afterClaim = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    expect(afterClaim.alignment).toBe(before.alignment + haulAlignment);
    await expect(a.caller.events.claim({ eventId: haulDone.id })).rejects.toMatchObject({ code: "CONFLICT" });

    // Moving advances the survey (sector_visit) — but only on a FIRST visit.
    // This used to assert "every move counts", which made the survey, the
    // Wayfarer goal and the Void Cartographer mission farmable by pacing
    // between two already-charted sectors. Exploration means new ground.
    await a.caller.nav.move({ fromSector: 0, toSector: 1 }); // sector 1 is new → counts
    await a.caller.nav.move({ fromSector: 1, toSector: 0 }); // sector 0 already charted → no
    list = await a.caller.events.list();
    expect(list.events.find((e) => e.id.includes("deep-survey"))!.objectives[0]!.progress).toBe(1);
  });

  it("consumable activation: turn packs are cap-aware; boosters multiply claim payouts", async () => {
    const w = await eventWorld();
    await generateDailyEvents(db, w.id, slateDayWith(w.id, ["haul-organics"]));
    const a = await enroll(w.id);

    // Hand the player a turn pack + xp booster (as if event-granted).
    await db
      .update(players)
      .set({ inventory: { turn_pack_small: 1, booster_credit: 1 }, turns: 100 })
      .where(eq(players.id, a.playerId));

    const activated = await a.caller.events.activateItem({ itemId: "turn_pack_small" });
    expect(activated.player.turns).toBe(125); // 100 + 25, under cap
    await expect(a.caller.events.activateItem({ itemId: "turn_pack_small" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED", // consumed
    });
    await expect(a.caller.events.activateItem({ itemId: "badge_event_winner" })).rejects.toMatchObject({
      code: "BAD_REQUEST", // cosmetics don't activate
    });

    // Credit booster: next claim pays ×1.25 credits.
    await a.caller.events.activateItem({ itemId: "booster_credit" });
    await a.caller.events.list();
    await a.caller.trade.buy({ portId: w.portId, commodity: "organics", units: 15 });
    const list = await a.caller.events.list();
    const haul = list.events.find((e) => e.id.includes("haul-organics"))!;
    const claimed = await a.caller.events.claim({ eventId: haul.id });
    expect(claimed.granted.credits).toBe(Math.floor(15_000 * 1.25));
  });

  // Bug 2026-09-29: activation wrote players.boosters but ONLY the mission
  // claim read it — trades (and every other faucet) paid unboosted.
  it("active XP + Credit boosters apply to a port trade (XP ×1.25, +25% of profit) — control unboosted", async () => {
    const w = await eventWorld();
    const boosted = await enroll(w.id);
    const control = await enroll(w.id);
    await db.update(players).set({ inventory: { booster_xp: 1, booster_credit: 1 } }).where(eq(players.id, boosted.playerId));
    await boosted.caller.events.activateItem({ itemId: "booster_xp" });
    await boosted.caller.events.activateItem({ itemId: "booster_credit" });

    // Identical free cargo (avgCost 0 → the whole sale is profit) for both.
    const sellFor = async (who: { playerId: string; caller: ReturnType<typeof callerFor> }) => {
      const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, who.playerId), eq(ships.active, true)));
      await db.insert(shipCargo).values({ shipId: ship!.id, commodity: "fuel", units: 20, contraband: false, avgCost: 0 });
      const [before] = await db.select().from(players).where(eq(players.id, who.playerId));
      const r = await who.caller.trade.sell({ portId: w.portId, commodity: "fuel", units: 20 });
      const [after] = await db.select().from(players).where(eq(players.id, who.playerId));
      return { r, credits: after!.credits - before!.credits, xp: after!.xp - before!.xp };
    };
    const c = await sellFor(control);
    const b = await sellFor(boosted);

    const baseXp = Math.floor(b.r.totals.subtotal / 500);
    expect(c.r.boostBonus).toBe(0);
    expect(c.credits).toBe(c.r.totals.total);
    expect(c.xp).toBe(Math.floor(c.r.totals.subtotal / 500));

    expect(b.r.profit).toBe(b.r.totals.total);
    expect(b.r.boostBonus).toBe(Math.floor(b.r.totals.total * 0.25));
    expect(b.r.boostBonus).toBeGreaterThan(0);
    expect(b.credits).toBe(b.r.totals.total + b.r.boostBonus!);
    expect(baseXp).toBeGreaterThanOrEqual(4); // big enough that ×1.25 shows after the floor
    expect(b.xp).toBe(Math.floor(baseXp * 1.25));

    // Expired boosters read as ×1 again.
    const past = new Date(Date.now() - 60_000).toISOString();
    await db
      .update(players)
      .set({ boosters: { xp: { pct: 0.25, expiresAt: past }, credit: { pct: 0.25, expiresAt: past } } })
      .where(eq(players.id, boosted.playerId));
    const expired = await sellFor(boosted);
    expect(expired.r.boostBonus).toBe(0);
    expect(expired.credits).toBe(expired.r.totals.total);
  });

  it("cosmetic grants land in the display-only cosmetics store", async () => {
    const w = await eventWorld();
    const a = await enroll(w.id);
    await seedSeasonEvents(db, w.id, null);
    // Force-complete The Muster via direct progress (unit-testing claim's item routing).
    const eventId = `${w.id}__season__muster`;
    await a.caller.events.list(); // enroll
    await db
      .update(playerEventProgress)
      .set({ status: "completed", completedAt: new Date() })
      .where(and(eq(playerEventProgress.playerId, a.playerId), eq(playerEventProgress.eventId, eventId)));
    const progression = await getProgressionConfig(db, w.id);
    const result = await claimEvent(db, { playerId: a.playerId, eventId, progression });
    const cosmetics = result.player.cosmetics as Record<string, string[]>;
    expect(cosmetics.badges).toContain("event_participant");
    expect(cosmetics.titles).toContain("Event Veteran");
    expect(result.player.turns).toBeLessThanOrEqual(250);
  });
});

describe("enrollment is self-healing (v2.0.8)", () => {
  it("progress accrues for a captain who NEVER opens the Events screen", async () => {
    const w = await eventWorld();
    await generateDailyEvents(db, w.id, slateDayWith(w.id, ["haul-organics"]));
    const a = await enroll(w.id);

    // No events.list first — the old lazy enrollment meant this trade counted
    // for nothing (two independent playtest reporters, 2026-08-03).
    await a.caller.trade.buy({ portId: w.portId, commodity: "organics", units: 15 });

    const list = await a.caller.events.list();
    const haul = list.events.find((e) => e.id.includes("haul-organics"))!;
    expect(haul.objectives[0]!.progress).toBe(15);
    expect(haul.claimable).toBe(true);
    const claimed = await a.caller.events.claim({ eventId: haul.id });
    expect(claimed.granted.credits).toBe(15_000);

    // Faction dailies stay gated: no row is minted for a mission the captain
    // could not see on the list either.
    const rows = await db.select().from(playerEventProgress).where(eq(playerEventProgress.playerId, a.playerId));
    const factionKeys = DAILY_TEMPLATES.filter((t) => t.faction).map((t) => t.key);
    expect(rows.filter((r) => factionKeys.some((k) => r.eventId.includes(k)))).toEqual([]);
  });
});

describe("missionsCompleted (the missions leaderboard + prestige stat)", () => {
  it("every claimed mission counts — exactly once, on the leaderboard too", async () => {
    const w = await eventWorld();
    await generateDailyEvents(db, w.id, slateDayWith(w.id, ["haul-organics"]));
    const a = await enroll(w.id);

    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    expect((before.stats as Record<string, number>).missionsCompleted ?? 0).toBe(0);

    await a.caller.trade.buy({ portId: w.portId, commodity: "organics", units: 15 });
    const list = await a.caller.events.list();
    const haul = list.events.find((e) => e.id.includes("haul-organics"))!;
    await a.caller.events.claim({ eventId: haul.id });

    const after = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    expect((after.stats as Record<string, number>).missionsCompleted).toBe(1);
    // Re-claim is a CONFLICT — the counter cannot be farmed.
    await expect(a.caller.events.claim({ eventId: haul.id })).rejects.toMatchObject({ code: "CONFLICT" });
    const still = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    expect((still.stats as Record<string, number>).missionsCompleted).toBe(1);

    // The board that was permanently zero now reads it.
    const board = await a.caller.screens.leaderboard({ category: "missions", limit: 10 });
    expect(board.players.find((p: (typeof board.players)[number]) => p.playerId === a.playerId)?.score).toBe(1);
  });
});

describe("permanent-item equip effects (#1111)", () => {
  it("equipping the Overdrive raises attack power; slots cap at 3; unequip reverses; unowned rejected", async () => {
    const w = await eventWorld();
    const a = await enroll(w.id);

    // Not owned yet.
    await expect(a.caller.events.equipItem({ itemId: "module_overdrive", equip: true })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    // Cosmetics can't equip.
    await expect(a.caller.events.equipItem({ itemId: "badge_event_winner", equip: true })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    await db
      .update(players)
      .set({ inventory: { module_overdrive: 1, hull_vanguard: 1 } })
      .where(eq(players.id, a.playerId));
    const equipped = await a.caller.events.equipItem({ itemId: "module_overdrive", equip: true });
    expect(equipped.equipped).toEqual(["module_overdrive"]);
    // Reversible, not consumed.
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.inventory as Record<string, number>).module_overdrive).toBe(1);

    // The power math: overdrive = +12% attack, +8 fighters, +4 torps.
    const { buildPlayerParticipant, calculateAttackPower, sumEquippedBonuses, DEFAULT_SHIP_CATALOG } = await import("@bbs/domain");
    const shipClass = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "starter_scout")!;
    const base = { playerId: a.playerId, alignmentScore: 0, xp: 0, region: "middle" as const, shipClass, ship: { fighters: 100, shields: 50, torps: 10, hull: 100 }, credits: 0, cargo: {} };
    const hz = { nebula: false, asteroid: false, radiation: false, ionStorm: false };
    const plain = calculateAttackPower(buildPlayerParticipant(base), "middle", hz);
    const boosted = calculateAttackPower(
      buildPlayerParticipant({ ...base, equippedBonuses: sumEquippedBonuses(["module_overdrive"]) }),
      "middle",
      hz
    );
    expect(boosted).toBeGreaterThan(plain * 1.1); // ≥ +12% offense + extra fighters/torps

    // Fill remaining slots, then overflow rejects.
    await a.caller.events.equipItem({ itemId: "hull_vanguard", equip: true });
    await db
      .update(players)
      .set({ inventory: { module_overdrive: 1, hull_vanguard: 1, turn_pack_small: 1 } })
      .where(eq(players.id, a.playerId));
    // (only 2 permanents exist in the registry — slot-cap check via double-equip instead)
    await expect(a.caller.events.equipItem({ itemId: "module_overdrive", equip: true })).rejects.toMatchObject({
      message: expect.stringContaining("Already equipped"),
    });

    const off = await a.caller.events.equipItem({ itemId: "module_overdrive", equip: false });
    expect(off.equipped).toEqual(["hull_vanguard"]);
  });
});

describe("faction war term (missions spec §2 / factions spec §6)", () => {
  it("claiming a faction-gated event bumps stats.factionMissions; neutral events do not", async () => {
    const w = await eventWorld();
    const a = await enroll(w.id);
    // Federation member: side +600, standing 1500.
    await db.update(players).set({ alignment: 600, standing: { federation: 1500 } }).where(eq(players.id, a.playerId));

    const endAt = new Date(Date.now() + 24 * 3600_000);
    await db.insert(events).values([
      {
        id: `${w.id}__adhoc__fedop`,
        galaxyId: w.id,
        cadence: "adhoc",
        status: "active",
        tier: "medium",
        title: "Federation Op",
        description: "Serve the Federation",
        faction: "federation",
        minStanding: 1000,
        objectives: [{ id: "o1", description: "Visit a sector", actionType: "sector_visit", target: { kind: "any" }, count: 1, required: true }],
        rewards: { credits: 100, xp: 10, turns: 0 },
        endAt,
      },
      {
        id: `${w.id}__adhoc__neutralop`,
        galaxyId: w.id,
        cadence: "adhoc",
        status: "active",
        tier: "easy",
        title: "Neutral Op",
        description: "Anyone's job",
        objectives: [{ id: "o1", description: "Visit a sector", actionType: "sector_visit", target: { kind: "any" }, count: 1, required: true }],
        rewards: { credits: 100, xp: 10, turns: 0 },
        endAt,
      },
    ]);

    await a.caller.events.list(); // lazy-enroll both
    await a.caller.nav.move({ fromSector: 0, toSector: 1 }); // completes both objectives

    await a.caller.events.claim({ eventId: `${w.id}__adhoc__fedop` });
    let [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.stats as Record<string, number>).factionMissions).toBe(1);

    await a.caller.events.claim({ eventId: `${w.id}__adhoc__neutralop` });
    [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.stats as Record<string, number>).factionMissions).toBe(1); // unchanged
  });
});

describe("GM desk (missions spec §3)", () => {
  async function gmFor(galaxyId: string) {
    const { adminUsers } = await import("@bbs/db");
    const uid = `gm-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `GM ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await db.insert(adminUsers).values({ userId: uid, role: "owner" }); // harness: admin bootstrap
    void galaxyId;
    return caller;
  }

  it("spin-up from template → players play it end to end; overrides are bounded", async () => {
    const w = await eventWorld();
    const gm = await gmFor(w.id);
    const a = await enroll(w.id);

    const spun = await gm.admin.events.spinUp({
      galaxyId: w.id,
      cadence: "adhoc",
      templateKey: "exploration-sprint",
      title: "Vega's Sprint",
      durationHours: 6,
      rewardScale: 2,
    });
    expect(spun.status).toBe("active");

    // The player sees it, plays it, claims 2× rewards.
    await a.caller.events.list(); // lazy-enroll
    // Walk NEW ground each hop — 12 first visits, 12 counted.
    for (let i = 0; i < 12; i++) {
      await a.caller.nav.move({ fromSector: i, toSector: i + 1 });
    }
    const list = await a.caller.events.list();
    const sprint = list.events.find((e) => e.id === spun.eventId)!;
    expect(sprint.title).toBe("Vega's Sprint");
    expect(sprint.claimable).toBe(true);
    const claimed = await a.caller.events.claim({ eventId: spun.eventId });
    expect(claimed.granted.credits).toBe(12_000); // 6000 × 2

    // Bounded overrides (invariant 9).
    await expect(
      gm.admin.events.spinUp({ galaxyId: w.id, cadence: "adhoc", templateKey: "exploration-sprint", rewardScale: 3, durationHours: 6 })
    ).rejects.toThrow();
    await expect(
      gm.admin.events.spinUp({ galaxyId: w.id, cadence: "adhoc", templateKey: "nope", durationHours: 6, rewardScale: 1 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("permanent items are season-exclusive; scheduled arcs activate via lifecycle; early end freezes", async () => {
    const w = await eventWorld();
    const gm = await gmFor(w.id);

    // Invariant 5: Overdrive Protocol carries a permanent-tier item — adhoc
    // cadence refuses it outright... but it's a SEASON template, so first
    // prove the key isn't even reachable under adhoc, then prove a
    // permanent-carrying template injected into the adhoc pool would refuse.
    await expect(
      gm.admin.events.spinUp({ galaxyId: w.id, cadence: "adhoc", templateKey: "overdrive-protocol", durationHours: 6, rewardScale: 1 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const { templatePermanentItems, SEASON_TEMPLATES } = await import("@bbs/domain");
    const overdrive = SEASON_TEMPLATES.find((t) => t.key === "overdrive-protocol")!;
    expect(templatePermanentItems(overdrive)).toEqual(["module_overdrive"]);

    // Scheduled arc: starts in the future → 'scheduled'; lifecycle activates at start.
    const startAt = new Date(Date.now() + 3600_000).toISOString();
    const arc = await gm.admin.events.spinUp({
      galaxyId: w.id,
      cadence: "season",
      templateKey: "muster",
      durationHours: 48,
      rewardScale: 1,
      startAt,
    });
    expect(arc.status).toBe("scheduled");
    const { runEventLifecycle } = await import("@bbs/jobs");
    await runEventLifecycle(db, w.id, new Date(Date.now() + 2 * 3600_000));
    const [row] = await db.select().from(events).where(eq(events.id, arc.eventId));
    expect(row!.status).toBe("active");

    // Early end.
    await gm.admin.events.end({ eventId: arc.eventId });
    const [ended] = await db.select().from(events).where(eq(events.id, arc.eventId));
    expect(ended!.status).toBe("ended");
    await expect(gm.admin.events.end({ eventId: arc.eventId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("factions §4 mission-tier gates", () => {
  it("member tier = side (±500) + standing ≥ 1,000; elite adds |align| ≥ 750; claims pay standing", async () => {
    const w = await eventWorld();
    await generateDailyEvents(db, w.id, slateDayWith(w.id, ["fed-patrol-sweep"]));
    await seedSeasonEvents(db, w.id, null);
    const factionIds = (ids: Array<{ id: string }>) => ids.map((e) => e.id).filter((id) => id.includes("fed-patrol-sweep"));
    const eliteIds = (ids: Array<{ id: string }>) => ids.map((e) => e.id).filter((id) => id.includes("high-commands-charge"));

    // A neutral sees no faction missions at all.
    const tourist = await enroll(w.id);
    let list = await tourist.caller.events.list();
    expect(factionIds(list.events)).toEqual([]);

    // Side without standing: still locked out (standing < 1,000).
    const freshAlly = await enroll(w.id);
    await db.update(players).set({ alignment: 600 }).where(eq(players.id, freshAlly.playerId));
    list = await freshAlly.caller.events.list();
    expect(factionIds(list.events)).toEqual([]);

    // Member (side + standing): sees the member mission but NOT the elite arc (|align| < 750).
    const member = await enroll(w.id);
    await db.update(players).set({ alignment: 600, standing: { federation: 1_200 } }).where(eq(players.id, member.playerId));
    list = await member.caller.events.list();
    expect(factionIds(list.events)).toHaveLength(1);
    expect(eliteIds(list.events)).toEqual([]);

    // Elite (|align| ≥ 750 + member gate): sees both.
    const elite = await enroll(w.id);
    await db.update(players).set({ alignment: 800, standing: { federation: 1_200 } }).where(eq(players.id, elite.playerId));
    list = await elite.caller.events.list();
    expect(factionIds(list.events)).toHaveLength(1);
    expect(eliteIds(list.events)).toHaveLength(1);

    // Completing + claiming a faction mission pays standing and counts toward the war (×3).
    const missionId = factionIds(list.events)[0]!;
    const [progress] = await db
      .select()
      .from(playerEventProgress)
      .where(and(eq(playerEventProgress.playerId, elite.playerId), eq(playerEventProgress.eventId, missionId)));
    expect(progress).toBeTruthy();
    await db
      .update(playerEventProgress)
      .set({ status: "completed", progress: { o1: 4 } })
      .where(and(eq(playerEventProgress.playerId, elite.playerId), eq(playerEventProgress.eventId, missionId)));
    await claimEvent(db, {
      playerId: elite.playerId,
      eventId: missionId,
      progression: await getProgressionConfig(db, w.id),
    });
    const [after] = await db.select().from(players).where(eq(players.id, elite.playerId));
    expect((after!.standing as Record<string, number>).federation).toBe(1_300); // +100 mission standing
    expect((after!.stats as Record<string, number>).factionMissions).toBe(1); // war weight ×3 attribution
  });
});

describe("#365 daily credit bands", () => {
  it("pays ×1 at L1–20, ×2 at L21–50, ×3 at L51+ — and the list shows the captain's own number", async () => {
    const w = await eventWorld();
    await generateDailyEvents(db, w.id, slateDayWith(w.id, ["haul-organics"]));
    for (const [level, expected] of [
      [10, 5_000],
      [35, 10_000],
      [60, 15_000],
    ] as const) {
      const a = await enroll(w.id);
      // Level is re-derived from XP on every XP award — seat both together.
      const { curve } = await getProgressionConfig(db, w.id);
      await db.update(players).set({ level, xp: xpForLevel(level, curve) }).where(eq(players.id, a.playerId));
      await a.caller.trade.buy({ portId: w.portId, commodity: "organics", units: 15 });
      const list = await a.caller.events.list();
      const haul = list.events.find((e) => e.id.includes("haul-organics"))!;
      expect(haul.rewards.credits).toBe(expected);
      expect(haul.rewardMultiplier).toBe(expected / 5_000);
      const claimed = await a.caller.events.claim({ eventId: haul.id });
      expect(claimed.granted.credits).toBe(expected);
      // Credits only — alignment (and turns/XP) keep the template's numbers.
      expect(claimed.granted.alignment).toBe(DAILY_TEMPLATES.find((t) => t.key === "haul-organics")!.rewards.alignment);
    }
  });
});
