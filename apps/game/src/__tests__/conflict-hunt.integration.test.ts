/**
 * Conflict-hunt fixes (2026-09-22) over real Postgres:
 *   - equipped shields PROTECT the row instead of inflating hull damage
 *   - symmetric loot: a winning defender loots the attacker's wallet
 *   - bounties collected in both directions (defender collects on a bountied attacker)
 *   - pod choice stamps fresh immunity at placement
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  bounties,
  bountyClaims,
  combatLogs,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  COMBAT_CONFIG,
  DEFAULT_BOUNTY_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  applyCombatLossesToRow,
  applyDamageWithHullSpill,
  sumEquippedBonuses,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";
import { choosePodDestination, destroyShipAndEjectPod } from "../repos/destruction.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `hunt-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s", pvpEnabled: true });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  return id;
}

async function enroll(galaxyId: string, credits: number) {
  const uid = `hunt-uid-${randomUUID().slice(0, 13)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Hnt ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function armShip(playerId: string, stats: { fighters?: number; shields?: number; torps?: number; hull?: number }) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  await db.update(ships).set(stats).where(eq(ships.id, ship!.id));
  return ship!.id;
}

async function creditsOf(playerId: string) {
  const [row] = await db.select({ credits: players.credits }).from(players).where(eq(players.id, playerId));
  return row!.credits;
}

/**
 * A weak attacker hits a strong defender until the DEFENDER wins (the 5%
 * clamp occasionally hands the underdog a win — reset and reroll). Returns
 * the winning fight plus both wallets as they stood right before it.
 */
async function fightUntilDefenderWins(a: string, b: string, opts: { bounty?: boolean } = {}) {
  for (let s = 1; s <= 80; s++) {
    await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, a));
    await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, b));
    await armShip(a, { fighters: 10, shields: 20, torps: 0, hull: 2_000 });
    await armShip(b, { fighters: 300, shields: 400, torps: 50, hull: 2_000 });
    const before = { attacker: await creditsOf(a), defender: await creditsOf(b) };
    const outcome = await initiateCombat(db, {
      playerId: a,
      target: { kind: "player", playerId: b },
      allowRetreat: false,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      market: DEFAULT_MARKET_CATALOG,
      ...(opts.bounty ? { bounty: DEFAULT_BOUNTY_CONFIG } : {}),
      seed: s,
    });
    if (outcome.result.winner === "defender") return { outcome, before };
  }
  throw new Error("defender never won");
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "hunt-tests");
  await seedShipCatalog(db, "hunt-tests");
});

describe("equipped shields protect the row (hull spec §3.2)", () => {
  it("an equipped shield item absorbs first — it never inflates the hull damage the row takes", async () => {
    const g = await world();
    const a = await enroll(g, 10_000);
    const b = await enroll(g, 8_000);
    // Zero row shields: under the old code EVERY point of D spilled to hull,
    // and D was sized off a pool that included the item's +40 shields.
    await armShip(a.playerId, { fighters: 300, shields: 0, torps: 50, hull: 100 });
    await armShip(b.playerId, { fighters: 10, shields: 20, torps: 0 });
    await db.update(players).set({ equippedEventItems: ["hull_vanguard"] }).where(eq(players.id, a.playerId));
    const equipped = sumEquippedBonuses(["hull_vanguard"]);
    expect(equipped.shields).toBeGreaterThan(0);

    const outcome = await initiateCombat(db, {
      playerId: a.playerId,
      target: { kind: "player", playerId: b.playerId },
      allowRetreat: false,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      market: DEFAULT_MARKET_CATALOG,
      seed: 7,
    });
    const D = outcome.result.effects.damage.attacker;
    const expected = applyCombatLossesToRow(
      { fighters: 300, shields: 0, torps: 50, hull: 100 },
      equipped,
      outcome.result.effects.attrition.attacker,
      D
    );
    const oldBug = applyDamageWithHullSpill({ shields: 0, hull: 100 }, D);
    expect(outcome.attacker.hullDamage).toBe(expected.hullLoss);
    expect(outcome.attacker.hullDamage).toBeLessThanOrEqual(oldBug.hullLoss);
    expect(outcome.attacker.destroyed).toBe(expected.destroyed);
    if (!expected.destroyed) {
      const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
      expect(ship!.hull).toBe(100 - expected.hullLoss);
      expect(ship!.shields).toBe(0); // the item's buffer is never debited from the row
    }
    if (D <= equipped.shields) expect(outcome.attacker.hullDamage).toBe(0);
  });
});

describe("symmetric loot (ruling 2026-09-22)", () => {
  it("a winning defender loots the attacker's wallet — zero-sum, logged as what actually moved", async () => {
    const g = await world();
    const a = await enroll(g, 10_000);
    const b = await enroll(g, 8_000);
    await db.update(players).set({ bankCredits: 50_000 }).where(eq(players.id, a.playerId));

    const { outcome, before } = await fightUntilDefenderWins(a.playerId, b.playerId);
    const loot = outcome.lootCredits;
    expect(loot).toBeGreaterThan(0);
    expect(loot).toBeLessThanOrEqual(before.attacker);
    expect(await creditsOf(a.playerId)).toBe(before.attacker - loot);
    expect(await creditsOf(b.playerId)).toBe(before.defender + loot);
    // Wallet only — the bank is untouchable.
    const [attacker] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(attacker!.bankCredits).toBe(50_000);

    const logs = await db.select().from(combatLogs).where(eq(combatLogs.attackerPlayerId, a.playerId));
    const last = logs.find((l) => (l.outcome as { seed: number }).seed === outcome.seed)!;
    expect(last.outcome).toMatchObject({ winner: "defender", lootCredits: loot, lootTo: "defender" });

    // The defender's private copy says what they won.
    const events = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, b.playerId), eq(outboxEvents.eventType, "CombatResolved")));
    expect(events.some((e) => (e.payload as { lootCredits?: number }).lootCredits === loot)).toBe(true);
  });
});

describe("bounties collected in both directions (conflict spec §2)", () => {
  it("a bountied attacker who loses pays out: player bounty = cash, faction bounty = a claim", async () => {
    const g = await world();
    const a = await enroll(g, 10_000);
    const b = await enroll(g, 8_000);
    const poster = randomUUID();
    await db.insert(bounties).values([
      { galaxyId: g, targetPlayerId: a.playerId, source: "player", postedByPlayerId: poster, amount: 5_000, expiresAt: new Date(Date.now() + 86_400_000) },
      { galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 7_000, expiresAt: null },
    ]);

    const { outcome, before } = await fightUntilDefenderWins(a.playerId, b.playerId, { bounty: true });
    const loot = outcome.lootCredits;
    expect(await creditsOf(b.playerId)).toBe(before.defender + loot + 5_000);
    expect(await creditsOf(a.playerId)).toBe(before.attacker - loot);

    const rows = await db.select().from(bounties).where(eq(bounties.targetPlayerId, a.playerId));
    expect(rows.every((r) => r.status === "collected" && r.collectedByPlayerId === b.playerId)).toBe(true);
    const claims = await db.select().from(bountyClaims).where(eq(bountyClaims.hunterPlayerId, b.playerId));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ faction: "federation", amount: 7_000, sourcePlayerId: a.playerId });

    const [defender] = await db.select().from(players).where(eq(players.id, b.playerId));
    const stats = defender!.stats as Record<string, number>;
    expect(stats.bountiesCollected).toBe(2);
    expect(stats.totalBountyCreditsEarned).toBe(5_000);
  });
});

describe("pod choice immunity (hull spec §6)", () => {
  it("a slow pod choice still lands the captain under a fresh 2-minute window", async () => {
    const g = await world();
    const a = await enroll(g, 1_000);
    const shipId = await armShip(a.playerId, { hull: 1 });
    await db.insert(planets).values({ galaxyId: g, sectorNumber: 1, name: "Haven", planetType: "terran", ownerPlayerId: a.playerId, isStarbase: true });
    await db
      .insert(ships)
      .values({ playerId: a.playerId, classKey: "patrol_corvette", name: "Spare", active: false, holds: 25, shields: 150, fighters: 33, torps: 17, hull: 125 });

    // Died ten minutes ago: the death-stamped window has long lapsed.
    const diedAt = new Date(Date.now() - 10 * 60_000);
    await db.transaction(async (tx) => {
      const [player] = await tx.select().from(players).where(eq(players.id, a.playerId)).for("update");
      const outcome = await destroyShipAndEjectPod(tx, { player: player!, shipId, cause: "test", now: diedAt });
      expect(outcome.podChoice).not.toBeNull();
    });

    const now = new Date();
    const chosen = await choosePodDestination(db, { playerId: a.playerId, destination: "starbase", now });
    expect(chosen.player.sectorNumber).toBe(1);
    expect(chosen.player.pvpImmuneUntil?.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
  });
});
