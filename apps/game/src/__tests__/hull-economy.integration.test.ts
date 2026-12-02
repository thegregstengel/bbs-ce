/**
 * W4 next-season hull economy (#395 PvP loot caps, #396 trade-in rung refund)
 * over real Postgres. The two halves every W4 rule must prove:
 *  - a galaxy WITHOUT the pinned `hull_economy` row (the live season) behaves
 *    exactly as before — legacy loot caps, no rung refund;
 *  - a newly created season pins the new rules and gets the new behaviour.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  creditLedgerDaily,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  LEGACY_HULL_ECONOMY_CONFIG,
  NEXT_SEASON_HULL_ECONOMY_CONFIG,
  TIER_CREDIT_CAPS,
  initialPortStock,
  upgradeLadder,
} from "@bbs/domain";
import { getHullEconomyConfig, pinSeasonHullEconomy } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "hull-econ-tests");
  await seedShipCatalog(db, "hull-econ-tests");
  await seedProgressionConfig(db, "hull-econ-tests");
});

/** A middle-space PvP world with a stardock in sector 0; `pinned` = created as a NEW season would be. */
async function world(pinned: boolean) {
  const id = `hull-econ-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s", pvpEnabled: true });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "fed_core" as const, territory: "federation" as const },
  ]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: archetype.name, archetype: "stardock" }).returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  if (pinned) await pinSeasonHullEconomy(db, { galaxyId: id, updatedBy: "test" });
  return id;
}

async function enroll(galaxyId: string, patch: Record<string, unknown> = {}) {
  const uid = `hull-econ-uid-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Hx ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  if (Object.keys(patch).length) await db.update(players).set(patch).where(eq(players.id, player.id));
  return { caller, playerId: player.id };
}

async function setActiveShip(playerId: string, set: Record<string, unknown>) {
  await db.update(ships).set(set).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

describe("season creation pins the hull economy (W4)", () => {
  it("a new season pins NEXT_SEASON values; an unpinned galaxy resolves to legacy", async () => {
    const uid = `hull-econ-admin-${randomUUID().slice(0, 10)}`;
    const admin = callerFor(uid);
    await admin.player.bootstrap({ displayName: `Adm ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await db.insert(adminUsers).values({ userId: uid, role: "owner" });
    const id = `hull-econ-s-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id, name: "Next Season", seed: "s", sectorCount: 60, maxPlayers: 5, durationDays: 84 });
    expect(await getHullEconomyConfig(db, id)).toEqual(NEXT_SEASON_HULL_ECONOMY_CONFIG);

    const live = await world(false);
    expect(await getHullEconomyConfig(db, live)).toEqual(LEGACY_HULL_ECONOMY_CONFIG);
  });
});

describe("#395 PvP wallet-loot caps by hull tier", () => {
  /** Rich defender, overwhelming attacker: the loot is always the attacker's cap. */
  async function lootFor(pinned: boolean, attackerClass: string): Promise<number> {
    const g = await world(pinned);
    const a = await enroll(g, { credits: 1_000 });
    const b = await enroll(g, { credits: 10_000_000, bankCredits: 50_000_000 });
    await setActiveShip(a.playerId, { classKey: attackerClass, fighters: 5_000, shields: 5_000, torps: 500, hull: 5_000 });
    await setActiveShip(b.playerId, { fighters: 1, shields: 1, torps: 0 });
    for (let seed = 1; seed <= 40; seed++) {
      const outcome = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "player", playerId: b.playerId },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed,
      });
      if (outcome.result.winner !== "attacker") continue;
      const [loser] = await db.select().from(players).where(eq(players.id, b.playerId));
      expect(loser!.credits).toBe(10_000_000 - outcome.lootCredits); // zero-sum, wallet only
      expect(loser!.bankCredits).toBe(50_000_000); // the bank stays untouchable
      return outcome.lootCredits;
    }
    throw new Error("no attacker win");
  }

  it("LIVE galaxy (no pinned row): today's caps exactly — T1 5k, T7 clamps to T5's 200k", async () => {
    expect(await lootFor(false, "starter_scout")).toBe(TIER_CREDIT_CAPS[0]);
    expect(await lootFor(false, "sovereign_argosy")).toBe(200_000);
  });

  it("NEW season: 10k at T1 … 500k at T7", async () => {
    expect(await lootFor(true, "starter_scout")).toBe(10_000);
    expect(await lootFor(true, "sovereign_argosy")).toBe(500_000);
  });
});

describe("#396 trade-in refunds 50% of the old hull's upgrade rungs", () => {
  const ledger = async (galaxyId: string) => {
    const rows = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, galaxyId));
    return Object.fromEntries(rows.map((r) => [r.category, r.amount]));
  };
  const t3 = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "tristar_hauler")!;
  const rungValue =
    upgradeLadder(t3, "holds")[0]!.cost + upgradeLadder(t3, "holds")[1]!.cost + upgradeLadder(t3, "shields")[0]!.cost;

  /** A T3 with two hold rungs and one shield rung, bought through the real upgrade path. */
  async function upgradedT3(pinned: boolean) {
    const g = await world(pinned);
    const w = await enroll(g, { credits: 5_000_000, xp: 5_000_000 });
    await w.caller.ship.buy({ classKey: "tristar_hauler" });
    await w.caller.ship.upgrade({ stat: "holds" });
    await w.caller.ship.upgrade({ stat: "holds" });
    await w.caller.ship.upgrade({ stat: "shields" });
    return { g, ...w };
  }
  const credits = async (w: { caller: ReturnType<typeof callerFor> }) => (await w.caller.player.me()).enrollment!.player.credits;

  it("LIVE galaxy (no pinned row): no refund, quote and charge unchanged", async () => {
    const w = await upgradedT3(false);
    const quote = (await w.caller.ship.shipyard()).hulls.find((h) => h.key === "vanguard_trader")!.swap!;
    expect(quote.tradeIn).toMatchObject({ rungRefund: 0, rungRefundValue: 0 });
    expect(quote.tradeIn.netCost).toBe(quote.tradeIn.sticker - quote.tradeIn.tradeInCredit);
    const before = await credits(w);
    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: false });
    expect(bought.player.credits).toBe(before - quote.tradeIn.netCost);
    expect((await ledger(w.g)).ship_rung_refund).toBeUndefined();
  });

  it("NEW season: the quote shows half the rung value, buy credits exactly it, the ledger records it", async () => {
    const w = await upgradedT3(true);
    const refund = Math.floor(rungValue * 0.5);
    expect(refund).toBeGreaterThan(0);
    const quote = (await w.caller.ship.shipyard()).hulls.find((h) => h.key === "vanguard_trader")!.swap!;
    expect(quote.tradeIn).toMatchObject({ rungRefund: refund, rungRefundValue: refund, oldHullKept: false });
    expect(quote.tradeIn.netCost).toBe(quote.tradeIn.sticker - quote.tradeIn.tradeInCredit - refund);
    // Keeping the hull keeps its rungs: nothing refunded, the value still shown.
    expect(quote.keep).toMatchObject({ rungRefund: 0, rungRefundValue: refund, netCost: quote.keep.sticker });

    const before = await credits(w);
    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: false });
    expect(bought.swap).toMatchObject({ rungRefund: refund, netCost: quote.tradeIn.netCost });
    expect(bought.player.credits).toBe(before - quote.tradeIn.netCost);
    expect(await ledger(w.g)).toMatchObject({ ship_rung_refund: refund, ship_trade_in: quote.tradeIn.tradeInCredit });
  });

  it("NEW season, Play-compat: a client sending NO keepOldHull (2.6.0) keeps the legacy purchase — no refund", async () => {
    const w = await upgradedT3(true);
    const before = await credits(w);
    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader" });
    expect(bought.swap).toBeUndefined();
    expect(bought.player.credits).toBe(before - 90_000);
    expect((await ledger(w.g)).ship_rung_refund).toBeUndefined();
  });

  it("NEW season: keepOldHull: true parks the hull with its rungs — no refund", async () => {
    const w = await upgradedT3(true);
    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: true });
    expect(bought.swap).toMatchObject({ rungRefund: 0, oldHullKept: true });
    expect((await ledger(w.g)).ship_rung_refund).toBeUndefined();
  });
});
