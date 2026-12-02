/**
 * Ship module integration tests — real router over real Postgres. The fixture
 * gives the player a stardock (Federation shipyard + repair) and a pirate
 * haven (Pirate shipyard, no repair) in sector 0.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { corps, createDb, creditLedgerDaily, galaxies, outboxEvents, planets, players, ports, portStock, seasons, sectors, seedMarketConfig, seedShipCatalog, shipCargo, ships, type Db } from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_PROGRESSION_CONFIG, DEFAULT_SHIP_CATALOG, effectiveHoldsOf, gateFor, initialPortStock, xpForLevel } from "@bbs/domain";
import { installOrUpgradeDrive } from "../repos/ship.js";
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

async function buildPort(galaxyId: string, sectorNumber: number, archetypeKey: string) {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber, name: `${archetype.name}`, archetype: archetypeKey })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

async function shipWorld(opts: { credits?: number; xp?: number } = {}) {
  const id = `ship-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await buildPort(id, 0, "stardock"); // Federation shipyard + repair + full market

  const uid = `ship-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: id });
  if (opts.credits !== undefined || opts.xp !== undefined) {
    await db
      .update(players)
      .set({ ...(opts.credits !== undefined ? { credits: opts.credits } : {}), ...(opts.xp !== undefined ? { xp: opts.xp } : {}) })
      .where(eq(players.id, player.id));
  }
  return { id, caller, playerId: player.id };
}

/** A second captain in an existing world (gap #34 corp-starbase cases). */
async function enrollIn(galaxyId: string) {
  const uid = `ship-uid2-${randomUUID().slice(0, 13)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ship-tests");
  await seedShipCatalog(db, "ship-tests");
});

// Gates are LADDER-DERIVED (100-ladder, 2026-08-15) and re-tuned per season —
// read them from the shipped config instead of pinning literals here.
const TIER_XP = (tier: number): number =>
  DEFAULT_SHIP_CATALOG.classes.find((c) => c.tier === tier && c.cost > 0 && !c.epic)!.xpRequired;
const GATE = (kind: string, key: string): number => gateFor(DEFAULT_PROGRESSION_CONFIG, kind, key);
const STARNAV_GATE = (level: number): number => DEFAULT_SHIP_CATALOG.drives.starnav.xpGates[level - 1]!;

describe("ship.shipyard", () => {
  it("lists the resident faction's hulls with XP gates evaluated", async () => {
    const w = await shipWorld({ xp: TIER_XP(2) });
    const { port, hulls } = await w.caller.ship.shipyard();
    expect(port.faction).toBe("Federation");
    // fed line (21) + neutral spine (21) — factions §6, T1–T7 (W3 #379) —
    // plus the 6 epic teaser rows that ALWAYS close the list (grant-only, unbuyable).
    expect(hulls).toHaveLength(48);
    expect(hulls.filter((h) => !h.epic)).toHaveLength(42);
    expect(hulls.slice(-6).every((h) => h.epic && h.canPurchase === false)).toBe(true);
    const forSale = hulls.filter((h) => !h.epic);
    const t1 = forSale.find((h) => h.tier === 1)!;
    const t3 = forSale.find((h) => h.tier === 3)!;
    expect(t1.canPurchase).toBe(true);
    // The denial is the tier gate ship.buy enforces, in levels (W3 #379).
    expect(t3).toMatchObject({ canPurchase: false, denial: expect.stringContaining("Requires level 23"), xpRequired: TIER_XP(3) });
    expect(t3.unlock).toEqual({ kind: "level", value: 23, label: "Level 23" });
  });

  it("W3 #379: T6 (L85) and T7 (Legend 5) are stocked on every line, locked with their reasons", async () => {
    const w = await shipWorld({ xp: TIER_XP(5) });
    const { hulls } = await w.caller.ship.shipyard();
    const t6 = hulls.filter((h) => !h.epic && h.tier === 6);
    const t7 = hulls.filter((h) => !h.epic && h.tier === 7);
    expect(t6).toHaveLength(6); // 3 fed + 3 neutral at a stardock
    expect(t7).toHaveLength(6);
    for (const h of t6) {
      expect(h).toMatchObject({ canPurchase: false, unlock: { kind: "level", value: 85, label: "Level 85" } });
      expect(h.denial).toContain("Requires level 85");
      expect(h.cost).toBe(h.faction === null ? 562_500 : 625_000);
    }
    for (const h of t7) {
      expect(h).toMatchObject({ canPurchase: false, unlock: { kind: "legend", value: 5, label: "Legend 5" } });
      expect(h.denial).toContain("Requires Legend 5");
      expect(h.cost).toBe(h.faction === null ? 1_350_000 : 1_500_000);
    }
  });

  it("puts the drive catalog on the wire (v2.0.4 one-copy: clients derive drive cards from it)", async () => {
    const w = await shipWorld();
    const { drives } = await w.caller.ship.shipyard();
    // The ladder-level fields (minLadderLevel/ladderLevelGates) are INTERNAL —
    // the seeds of per-season derivation, deliberately stripped by the output
    // schema. The wire carries the resolved absolutes only.
    const { minLadderLevel: _w, ...warp } = DEFAULT_SHIP_CATALOG.drives.warp;
    const { ladderLevelGates: _s, ...starnav } = DEFAULT_SHIP_CATALOG.drives.starnav;
    expect(drives).toEqual({ ...DEFAULT_SHIP_CATALOG.drives, warp, starnav });
  });

  it("puts renameCost, restock prices, and real hull upgradeCaps on the wire (v2.0.7)", async () => {
    const w = await shipWorld();
    const catalog = await w.caller.ship.shipyard();
    expect(catalog.renameCost).toBe(DEFAULT_SHIP_CATALOG.renameCost);
    // Neutral player at a stardock: no faction discount, prices verbatim.
    expect(catalog.restock).toEqual({
      perFighter: DEFAULT_SHIP_CATALOG.restock.perFighter,
      perTorp: DEFAULT_SHIP_CATALOG.restock.perTorp,
    });
    // upgradeCaps are the per-stat cap FRACTIONS (were zod-stripped before,
    // so clients fabricated stat projections).
    const merchant = catalog.hulls.find((h) => h.key === "nebula_merchant")!;
    const domainRow = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "nebula_merchant")!;
    expect(merchant.upgradeCaps).toEqual(domainRow.upgradeCaps);
    // Epic silhouettes stay fully redacted — caps included.
    const silhouette = catalog.hulls.find((h) => h.key.startsWith("epic_silhouette"));
    if (silhouette) expect(silhouette.upgradeCaps).toEqual({ holds: 0, shields: 0, fighters: 0, torps: 0, hull: 0 });
  });

  it("puts the active ship's upgrade ladders on the wire and advances the tier after a purchase (v2.0.7)", async () => {
    const w = await shipWorld({ credits: 100_000 });
    await w.caller.ship.buy({ classKey: "nebula_merchant" }); // holds 60, baseCost holds 50

    const before = await w.caller.ship.shipyard();
    expect(before.upgrades.holds.tier).toBe(0);
    expect(before.upgrades.holds.tiers).toHaveLength(5);
    // Tier 1 matches the ship.upgrade quote exactly: 60×0.30=18 gain @ 50×8=400.
    expect(before.upgrades.holds.tiers[0]).toEqual({ tier: 1, gain: 18, cost: 400 });
    // Ladder gains sum to floor(base × cap) — the same invariant the domain enforces.
    const domainRow = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "nebula_merchant")!;
    for (const stat of ["holds", "shields", "fighters", "torps"] as const) {
      const total = before.upgrades[stat].tiers.reduce((a, t) => a + t.gain, 0);
      expect(total).toBe(Math.floor(domainRow.baseStats[stat] * domainRow.upgradeCaps[stat]));
    }

    await w.caller.ship.upgrade({ stat: "holds" });
    const after = await w.caller.ship.shipyard();
    expect(after.upgrades.holds.tier).toBe(1);
    expect(after.upgrades.shields.tier).toBe(0);
  });
});

describe("ship.buy", () => {
  it("buys a hull, garages the starter, transfers cargo, and debits exactly the cost", async () => {
    const w = await shipWorld({ credits: 50_000 });
    // Load 10 fuel onto the starter first (stardock sells everything).
    const { port } = await w.caller.ship.shipyard();
    await w.caller.trade.buy({ portId: port.id, commodity: "fuel", units: 10 });
    const creditsAfterFuel = (await w.caller.player.me()).enrollment!.player.credits;

    const result = await w.caller.ship.buy({ classKey: "nebula_merchant", name: "Big Hauler" });
    expect(result.ship).toMatchObject({
      classKey: "nebula_merchant",
      name: "Big Hauler",
      active: true,
      holds: 60,
      shields: 150,
    });
    expect(result.player.credits).toBe(creditsAfterFuel - 4_500);
    expect(result.cargoLostUnits).toBe(0); // 10 fuel fits in 60 holds
    // v2.0.4 hangar economics: the sale records what was charged, and every
    // shipDetail quotes its trade-in (4,500 neutral −10% #367 × 0.64 resaleRate).
    expect(result.ship.purchasePrice).toBe(4_500);
    expect(result.ship.tradeInValue).toBe(2_880);

    const { ships: garage } = await w.caller.ship.garage();
    expect(garage).toHaveLength(2);
    // The starter was never bought — purchasePrice 0, not null.
    expect(garage.find((s) => s.classKey === "starter_scout")).toMatchObject({ active: false, purchasePrice: 0 });
  });

  it("enforces XP gates, faction stock, and credits", async () => {
    const w = await shipWorld({ credits: 500_000, xp: 0 });
    // Progression spec §4: the level gate fronts the v1 per-hull XP gate.
    await expect(w.caller.ship.buy({ classKey: "corestar_freighter" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining(`Requires level ${GATE("ship_tier", "2")}`),
    });
    // The two gates now COINCIDE by construction: TIER_XP is derived from the
    // ship_tier ladder (2026-08-15), so one XP short of the hull requirement is
    // also one XP short of the level — and the level gate, being in front,
    // is the one that speaks. Previously these were independent numbers and
    // whichever happened to be stricter won silently.
    await db.update(players).set({ xp: TIER_XP(2) - 1 }).where(eq(players.id, w.playerId));
    await expect(w.caller.ship.buy({ classKey: "corestar_freighter" })).rejects.toMatchObject({
      message: expect.stringContaining(`Requires level ${GATE("ship_tier", "2")}`),
    });
    // Exactly at the gate, both doors open together.
    await db.update(players).set({ xp: TIER_XP(2) }).where(eq(players.id, w.playerId));
    await w.caller.ship.buy({ classKey: "corestar_freighter" });
    await db.update(players).set({ xp: 0, level: 1 }).where(eq(players.id, w.playerId));
    await expect(w.caller.ship.buy({ classKey: "starter_scout" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(w.caller.ship.buy({ classKey: "no_such_hull" })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const poor = await shipWorld({ credits: 100 });
    await expect(poor.caller.ship.buy({ classKey: "nebula_merchant" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("credits"),
    });
  });

  it("tier 3+ purchases emit a public ShipCommissioned story; tier 1 stays quiet (v2.0.4)", async () => {
    const w = await shipWorld({ credits: 10_000_000, xp: 100_000 });
    await db.update(players).set({ level: 50 }).where(eq(players.id, w.playerId));
    const commissioned = () =>
      db
        .select()
        .from(outboxEvents)
        .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "ShipCommissioned")));

    await w.caller.ship.buy({ classKey: "nebula_merchant" }); // tier 1 — no galaxy news
    expect(await commissioned()).toHaveLength(0);

    await w.caller.ship.buy({ classKey: "tristar_hauler" }); // tier 3 — capital-class news
    const events = await commissioned();
    expect(events).toHaveLength(1);
    expect(events[0]!.playerId).toBeNull(); // PUBLIC lane
    expect(events[0]!.payload).toMatchObject({ classKey: "tristar_hauler", tier: 3, sectorNumber: 0 });
    const p = events[0]!.payload as { handle?: string; shipName?: string };
    expect(p.handle).toBeTruthy();
    expect(p.shipName).toBeTruthy();
  });

  it("squeezes cargo against the NEW hull's EFFECTIVE holds (cargo_capacity_bonus counts)", async () => {
    const w = await shipWorld({ credits: 10_000_000, xp: 5_000_000 });
    await db.update(players).set({ level: 100 }).where(eq(players.id, w.playerId));
    const galleon = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "federation_galleon")!;
    const effective = effectiveHoldsOf(galleon, { holds: galleon.baseStats.holds, upgrades: {} });
    expect(effective).toBeGreaterThan(galleon.baseStats.holds); // +10% bonus hull
    // Give the starter room for exactly the galleon's effective capacity.
    const [starter] = await db.select().from(ships).where(and(eq(ships.playerId, w.playerId), eq(ships.active, true)));
    await db.update(ships).set({ holds: effective }).where(eq(ships.id, starter!.id));
    await db.insert(shipCargo).values({ shipId: starter!.id, commodity: "fuel", units: effective, contraband: false, avgCost: 10 });

    const bought = await w.caller.ship.buy({ classKey: "federation_galleon" });
    // The bug: squeezed against base holds (320) and destroyed 32 units that fit.
    expect(bought.cargoLostUnits).toBe(0);
    const cargo = await db.select().from(shipCargo).where(eq(shipCargo.shipId, bought.ship.id));
    expect(cargo.reduce((n, l) => n + l.units, 0)).toBe(effective);
  });

  it("downsizing past the cargo aboard: trade-in is refused, a kept hull keeps the overflow (#349)", async () => {
    const w = await shipWorld({ credits: 200_000, xp: TIER_XP(2) });
    const { port } = await w.caller.ship.shipyard();
    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // 90 holds
    await w.caller.trade.buy({ portId: port.id, commodity: "fuel", units: 80 });

    // Trading in would destroy 20 units — refused with a clear message, nothing changes.
    await expect(w.caller.ship.buy({ classKey: "nebula_merchant", keepOldHull: false })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("keep your old hull"),
    });
    const quote = (await w.caller.ship.shipyard()).hulls.find((h) => h.key === "nebula_merchant")!.swap!;
    expect(quote.tradeIn.blocked).toBeTruthy();
    expect(quote.keep.blocked).toBeNull();

    // Keeping it: 60 move, 20 stay aboard the garaged freighter — nothing lost.
    const downsized = await w.caller.ship.buy({ classKey: "nebula_merchant", keepOldHull: true });
    expect(downsized.cargoLostUnits).toBe(0);
    const moved = await db.select().from(shipCargo).where(eq(shipCargo.shipId, downsized.ship.id));
    expect(moved.reduce((n, l) => n + l.units, 0)).toBe(60);
    const freighter = (await w.caller.ship.garage()).ships.find((s) => s.classKey === "corestar_freighter")!;
    const left = await db.select().from(shipCargo).where(eq(shipCargo.shipId, freighter.id));
    expect(left.reduce((n, l) => n + l.units, 0)).toBe(20);
  });
});

describe("hull swap: trade-in (#349) + drive refit (#350)", () => {
  const ledger = async (galaxyId: string) => {
    const rows = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, galaxyId));
    return Object.fromEntries(rows.map((r) => [r.category, r.amount]));
  };
  const credits = async (w: { caller: ReturnType<typeof callerFor> }) => (await w.caller.player.me()).enrollment!.player.credits;

  it("buying a T4 from a T3 charges 90k − 23,040 (neutral −10%, #367) and sells the T3 (the issue's done-when)", async () => {
    const w = await shipWorld({ credits: 1_000_000, xp: 5_000_000 });
    await w.caller.ship.buy({ classKey: "tristar_hauler" }); // T3, 36k (neutral −10%) — the starter is kept (worth 0)
    const before = await credits(w);

    // The quote, before purchase, says exactly what buy will charge.
    const quote = (await w.caller.ship.shipyard()).hulls.find((h) => h.key === "vanguard_trader")!.swap!;
    expect(quote.tradeIn).toMatchObject({ sticker: 90_000, tradeInCredit: 23_040, refitFee: 0, netCost: 66_960, oldHullKept: false });
    expect(quote.keep).toMatchObject({ tradeInCredit: 0, netCost: 90_000, oldHullKept: true, keptReason: "requested" });

    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: false });
    expect(bought.player.credits).toBe(before - 66_960);
    expect(bought.swap).toMatchObject({ tradeInCredit: 23_040, netCost: 66_960, oldHullKept: false });
    expect(bought.ship.purchasePrice).toBe(90_000);
    const garage = (await w.caller.ship.garage()).ships.map((s) => s.classKey).sort();
    expect(garage).toEqual(["starter_scout", "vanguard_trader"]);
    // Gross flows: both stickers burned, the trade-in minted.
    expect(await ledger(w.id)).toMatchObject({ ship_purchase: 126_000, ship_trade_in: 23_040 });
  });

  it("W3 #379: T5 → T6 → T7 trades in with warp + tesseract riding along; T7 opens at exactly Legend 5", async () => {
    const w = await shipWorld({ credits: 20_000_000, xp: TIER_XP(6) });
    await db
      .update(ships)
      .set({ classKey: "federation_galleon", upgrades: { warpDrive: { installed: true, level: 1 }, tesseract: { installed: true } } })
      .where(and(eq(ships.playerId, w.playerId), eq(ships.active, true)));
    const t6 = await w.caller.ship.buy({ classKey: "imperial_freighter", keepOldHull: false });
    // T5 neutral 225k × 64% back; both drives mount on T6 (tesseract T5+) and move.
    expect(t6.swap).toMatchObject({ sticker: 562_500, tradeInCredit: 144_000, oldHullKept: false });
    expect(t6.swap!.drives.every((d) => d.transfers)).toBe(true);
    expect(t6.ship.tech).toMatchObject({ warpDrive: { installed: true, level: 1 }, tesseract: { installed: true } });
    expect(t6.ship.tier).toBe(6);

    // One XP short of Legend 5: the Legend gate speaks.
    await db.update(players).set({ xp: TIER_XP(7) - 1 }).where(eq(players.id, w.playerId));
    await expect(w.caller.ship.buy({ classKey: "sovereign_argosy", keepOldHull: false })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Requires Legend 5 (you are Legend 4)"),
    });
    await db.update(players).set({ xp: TIER_XP(7) }).where(eq(players.id, w.playerId));
    const t7 = await w.caller.ship.buy({ classKey: "sovereign_argosy", keepOldHull: false });
    expect(t7.swap).toMatchObject({ sticker: 1_350_000, tradeInCredit: 360_000, oldHullKept: false }); // 562.5k × 64%
    expect(t7.ship.tech).toMatchObject({ warpDrive: { installed: true }, tesseract: { installed: true } });
    expect(t7.ship.tier).toBe(7);
  });

  it("Play-compat: NO keepOldHull (2.6.0 client) = the legacy purchase exactly", async () => {
    const w = await shipWorld({ credits: 5_000_000, xp: 5_000_000 });
    const { port } = await w.caller.ship.shipyard();
    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // T2, 90 holds
    await w.caller.ship.installDrive({ drive: "warp" });
    await w.caller.ship.installDrive({ drive: "starnav" });
    await w.caller.trade.buy({ portId: port.id, commodity: "fuel", units: 80 });
    const before = await credits(w);

    // Downsize to 60 holds with no flag: full price, hull parked WITH its
    // drives, no refit, cargo squeezed (pre-#349 behaviour, not refused).
    const bought = await w.caller.ship.buy({ classKey: "nebula_merchant" });
    expect(bought.player.credits).toBe(before - 4_500);
    expect(bought.cargoLostUnits).toBe(20); // 80 → floor(80 × 60/80) = 60
    expect(bought.swap).toBeUndefined();
    expect(bought.ship.tech.warpDrive.installed).toBe(false);
    expect(bought.ship.tech.starNav.installed).toBe(false);
    const old = (await w.caller.ship.garage()).ships.find((s) => s.classKey === "corestar_freighter")!;
    expect(old).toMatchObject({ active: false });
    expect(old.tech.warpDrive).toEqual({ installed: true, level: 1 });
    expect(old.tech.starNav).toEqual({ installed: true, level: 1 });
    const left = await db.select().from(shipCargo).where(eq(shipCargo.shipId, old.id));
    expect(left).toHaveLength(0); // overflow destroyed, as before
    const l = await ledger(w.id);
    expect(l.ship_trade_in).toBeUndefined();
    expect(l.ship_refit).toBeUndefined();

    // And a T3 → T4 with no flag pays the full sticker, the T3 parked.
    await w.caller.ship.buy({ classKey: "tristar_hauler" });
    const c2 = await credits(w);
    const t4 = await w.caller.ship.buy({ classKey: "vanguard_trader" });
    expect(t4.player.credits).toBe(c2 - 90_000);
    expect((await w.caller.ship.garage()).ships.map((s) => s.classKey).sort()).toEqual(
      ["corestar_freighter", "nebula_merchant", "starter_scout", "tristar_hauler", "vanguard_trader"].sort()
    );
  });

  it("keepOldHull parks the old hull in the garage at full price", async () => {
    const w = await shipWorld({ credits: 1_000_000, xp: 5_000_000 });
    await w.caller.ship.buy({ classKey: "tristar_hauler" });
    const before = await credits(w);
    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: true });
    expect(bought.player.credits).toBe(before - 90_000);
    expect((await w.caller.ship.garage()).ships.map((s) => s.classKey).sort()).toEqual([
      "starter_scout",
      "tristar_hauler",
      "vanguard_trader",
    ]);
    expect((await ledger(w.id)).ship_trade_in).toBeUndefined();
  });

  it("drives move to the new hull for 10% of their catalog value; the kept hull is stripped of them", async () => {
    const w = await shipWorld({ credits: 5_000_000, xp: 5_000_000 });
    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // T2 — warp-capable
    await w.caller.ship.installDrive({ drive: "warp" }); // L1 15k
    await w.caller.ship.installDrive({ drive: "warp" }); // L2 +30k → 45k value
    await w.caller.ship.installDrive({ drive: "starnav" }); // L1 100k
    const before = await credits(w);

    const bought = await w.caller.ship.buy({ classKey: "tristar_hauler", keepOldHull: true });
    expect(bought.swap!.refitFee).toBe(14_500); // 10% × (45k + 100k)
    expect(bought.player.credits).toBe(before - 36_000 - 14_500);
    expect(bought.ship.tech.warpDrive).toEqual({ installed: true, level: 2 });
    expect(bought.ship.tech.starNav).toEqual({ installed: true, level: 1 });
    const old = (await w.caller.ship.garage()).ships.find((s) => s.classKey === "corestar_freighter")!;
    expect(old.tech.warpDrive.installed).toBe(false);
    expect(old.tech.starNav.installed).toBe(false);
    expect((await ledger(w.id)).ship_refit).toBe(14_500);

    // Trade the T3 in for a T4: the drives follow again, 64% of 36k credited.
    const next = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: false });
    expect(next.swap).toMatchObject({ tradeInCredit: 23_040, refitFee: 14_500, netCost: 90_000 - 23_040 + 14_500 });
    expect(next.ship.tech.warpDrive).toEqual({ installed: true, level: 2 });
  });

  it("a drive the new hull can't mount stays aboard the old hull, which is kept (never destroyed, nothing minted)", async () => {
    const w = await shipWorld({ credits: 5_000_000, xp: 5_000_000 });
    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // T2
    await w.caller.ship.installDrive({ drive: "warp" });
    await w.caller.ship.installDrive({ drive: "starnav" });
    const before = await credits(w);

    // T1 can't mount warp (minHullTier 2). StarNav still moves.
    const bought = await w.caller.ship.buy({ classKey: "nebula_merchant", keepOldHull: false });
    expect(bought.swap).toMatchObject({ oldHullKept: true, keptReason: "drive_wont_fit", tradeInCredit: 0, refitFee: 10_000 });
    expect(bought.player.credits).toBe(before - 4_500 - 10_000);
    expect(bought.ship.tech.warpDrive.installed).toBe(false);
    expect(bought.ship.tech.starNav).toEqual({ installed: true, level: 1 });
    const old = (await w.caller.ship.garage()).ships.find((s) => s.classKey === "corestar_freighter")!;
    expect(old.tech.warpDrive).toEqual({ installed: true, level: 1 });
    expect(old.tech.starNav.installed).toBe(false);
  });

  it("refuses when the net price can't be met, quoting the net", async () => {
    const w = await shipWorld({ credits: 1_000_000, xp: 5_000_000 });
    await w.caller.ship.buy({ classKey: "tristar_hauler" });
    await db.update(players).set({ credits: 66_959 }).where(eq(players.id, w.playerId));
    await expect(w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: false })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("66960"),
    });
    await db.update(players).set({ credits: 66_960 }).where(eq(players.id, w.playerId));
    const bought = await w.caller.ship.buy({ classKey: "vanguard_trader", keepOldHull: false });
    expect(bought.player.credits).toBe(0);
  });
});

describe("cloak break-on-action (v1 #815) at the shipyard", () => {
  it("spending credits on a ship mutation drops the cloak; a refused one does not", async () => {
    const w = await shipWorld({ credits: 100_000 });
    const cloak = () => db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, w.playerId));
    const cloakedUntil = async () => (await db.select().from(players).where(eq(players.id, w.playerId)))[0]!.cloakedUntil;

    await cloak();
    await expect(w.caller.ship.buy({ classKey: "no_such_hull" })).rejects.toBeTruthy();
    expect(await cloakedUntil()).not.toBeNull();

    await w.caller.ship.buy({ classKey: "nebula_merchant" });
    expect(await cloakedUntil()).toBeNull();

    await cloak();
    await w.caller.ship.upgrade({ stat: "holds" });
    expect(await cloakedUntil()).toBeNull();
  });
});

describe("ship.switch / ship.sellShip", () => {
  it("switches for free at a shipyard and trades in the garaged hull at 64%", async () => {
    const w = await shipWorld({ credits: 50_000 });
    await w.caller.ship.buy({ classKey: "nebula_merchant" });
    const { ships: garage } = await w.caller.ship.garage();
    const starter = garage.find((s) => s.classKey === "starter_scout")!;

    const switched = await w.caller.ship.switch({ shipId: starter.id });
    expect(switched).toMatchObject({ id: starter.id, active: true });

    // Now the merchant is inactive — sell it: 4500 (neutral −10%) × 0.64 = 2880.
    const merchant = garage.find((s) => s.classKey === "nebula_merchant")!;
    const credits = (await w.caller.player.me()).enrollment!.player.credits;
    const sale = await w.caller.ship.sellShip({ shipId: merchant.id });
    expect(sale.creditsReceived).toBe(2_880);
    expect(sale.player.credits).toBe(credits + 2_880);
  });

  it("refuses selling the active or last ship", async () => {
    const w = await shipWorld({ credits: 50_000 });
    const { ships: garage } = await w.caller.ship.garage();
    await expect(w.caller.ship.sellShip({ shipId: garage[0]!.id })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED", // active AND last — active check fires first
    });
  });

  /**
   * Gap #34: v1 #899 called a starport OR a Starbase you (or your corp) hold
   * a STORAGE POINT. The v2 port kept only the starport half, so the Hangar
   * panel PlanetLandingScreen renders inside its Starbase section threw
   * NO_SHIPYARD on every tap — while its own comment claimed otherwise.
   */
  describe("switching at a Starbase (gap #34)", () => {
    /** Buy a second hull at the stardock, then fly to the empty sector 1. */
    async function stranded() {
      // XP funds the corp-founding level gate the corp cases need.
      const w = await shipWorld({ credits: 50_000, xp: 5_000 });
      await w.caller.ship.buy({ classKey: "nebula_merchant" });
      const { ships: garage } = await w.caller.ship.garage();
      const starter = garage.find((s) => s.classKey === "starter_scout")!;
      await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, w.playerId));
      return { ...w, starterId: starter.id };
    }

    /** Put a set of captains in one corp without paying the founding fee. */
    async function sameCorp(playerIds: string[], galaxyId: string) {
      const [corp] = await db
        .insert(corps)
        .values({ galaxyId, name: `Cp ${randomUUID().replace(/-/g, "").slice(0, 10)}`, leaderPlayerId: playerIds[0]!, foundedByPlayerId: playerIds[0]! })
        .returning();
      for (const id of playerIds) {
        await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, id));
      }
      return corp!.id;
    }

    async function starbaseAt(galaxyId: string, sectorNumber: number, ownerPlayerId: string | null) {
      const [planet] = await db
        .insert(planets)
        .values({ galaxyId, sectorNumber, name: "Base World", planetType: "terran", isStarbase: true, ownerPlayerId })
        .returning();
      return planet!;
    }

    it("still refuses a swap in open space", async () => {
      const w = await stranded();
      await expect(w.caller.ship.switch({ shipId: w.starterId })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining("Starport"),
      });
    });

    it("allows the swap at YOUR OWN Starbase", async () => {
      const w = await stranded();
      await starbaseAt(w.id, 1, w.playerId);
      expect(await w.caller.ship.switch({ shipId: w.starterId })).toMatchObject({ id: w.starterId, active: true });
    });

    it("allows the swap at a CORP-MATE's Starbase, matching the ship pool's rule", async () => {
      const w = await stranded();
      const mate = await enrollIn(w.id);
      // Written straight to the rows: this test is about the storage-point
      // rule, not about affording the 50k founding fee.
      const corpId = await sameCorp([w.playerId, mate.playerId], w.id);
      void corpId;
      await starbaseAt(w.id, 1, mate.playerId);
      expect(await w.caller.ship.switch({ shipId: w.starterId })).toMatchObject({ id: w.starterId, active: true });
    });

    it("refuses a STRANGER's Starbase, and a corp-mate's Starbase in another sector", async () => {
      const w = await stranded();
      const stranger = await enrollIn(w.id);
      const planet = await starbaseAt(w.id, 1, stranger.playerId);
      await expect(w.caller.ship.switch({ shipId: w.starterId })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      // Same corp now, but the base is a sector away — swaps are something you
      // do standing there (the pool's rule, not fleet cargo's galaxy-wide one).
      await sameCorp([w.playerId, stranger.playerId], w.id);
      await db.update(planets).set({ sectorNumber: 0 }).where(eq(planets.id, planet.id));
      await expect(w.caller.ship.switch({ shipId: w.starterId })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    });

    it("does NOT turn a Starbase into a shipyard — buying, selling and upgrades still need one", async () => {
      const w = await stranded();
      await starbaseAt(w.id, 1, w.playerId);
      await expect(w.caller.ship.buy({ classKey: "starter_scout" })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      await expect(w.caller.ship.upgrade({ stat: "shields" })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      const { ships: garage } = await w.caller.ship.garage();
      const inactive = garage.find((s) => !s.active)!;
      await expect(w.caller.ship.sellShip({ shipId: inactive.id })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    });
  });
});

describe("ship.upgrade", () => {
  it("walks the v1 milestone ladder: gain applied to stats, tier recorded, cost debited", async () => {
    const w = await shipWorld({ credits: 100_000 });
    await w.caller.ship.buy({ classKey: "nebula_merchant" }); // holds 60, baseCost holds 50

    const t1 = await w.caller.ship.upgrade({ stat: "holds" });
    expect(t1).toMatchObject({ tier: 1, gain: 18, cost: 400 }); // 60×0.30 / 50×8
    expect(t1.ship.holds).toBe(78);
    expect(t1.ship.tech.holdTier).toBe(1);
    expect(t1.ship.maxStats.holds).toBe(78);

    // Shields: 150 base × 0.5 cap; tier1 cumulative floor(75 × 0.3125) = 23.
    const s1 = await w.caller.ship.upgrade({ stat: "shields" });
    expect(s1).toMatchObject({ tier: 1, gain: 23, cost: 800 });
  });

  it("stops at tier 5", async () => {
    const w = await shipWorld({ credits: 10_000_000 });
    await w.caller.ship.buy({ classKey: "nebula_merchant" });
    for (let i = 0; i < 5; i++) await w.caller.ship.upgrade({ stat: "shields" });
    const { ships: garage } = await w.caller.ship.garage();
    const ship = garage.find((s) => s.active)!;
    expect(ship.shields).toBe(150 + 75); // full 0.5 cap realized
    await expect(w.caller.ship.upgrade({ stat: "shields" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("fully upgraded"),
    });
  });
});

describe("ship.installDrive", () => {
  it("gates warp installs on hull tier first (starter is tier 1)", async () => {
    const w = await shipWorld({ credits: 500_000, xp: 50 });
    await expect(w.caller.ship.installDrive({ drive: "warp" })).rejects.toMatchObject({
      message: expect.stringContaining("tier-2"),
    });
  });

  it("installs and upgrades warp + starnav on a qualifying setup", async () => {
    // Exactly the StarNav L2 gate: enough for warp + StarNav 1–2, short of 3.
    const w = await shipWorld({ credits: 1_000_000, xp: STARNAV_GATE(2) });
    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // tier 2

    const install = await w.caller.ship.installDrive({ drive: "warp" });
    expect(install).toMatchObject({ cost: 15_000, level: 1 });
    const up = await w.caller.ship.installDrive({ drive: "warp" });
    expect(up).toMatchObject({ cost: 30_000, level: 2 }); // (level 2) × 15k

    const nav = await w.caller.ship.installDrive({ drive: "starnav" });
    expect(nav).toMatchObject({ cost: 100_000, level: 1 });
    const nav2 = await w.caller.ship.installDrive({ drive: "starnav" });
    expect(nav2).toMatchObject({ cost: 200_000, level: 2 });

    await expect(w.caller.ship.installDrive({ drive: "starnav" })).rejects.toMatchObject({
      message: expect.stringContaining(String(STARNAV_GATE(3))), // level 3 gate
    });

    // The tesseract level gate fronts the tier-5 hull gate (progression §4)...
    await expect(w.caller.ship.installDrive({ drive: "tesseract" })).rejects.toMatchObject({
      message: expect.stringContaining(`Requires level ${GATE("upgrade", "tesseract")}`),
    });
    // ...and past it, the hull requirement still holds.
    await db
      .update(players)
      .set({ xp: xpForLevel(GATE("upgrade", "tesseract"), DEFAULT_PROGRESSION_CONFIG.curve) })
      .where(eq(players.id, w.playerId));
    await expect(w.caller.ship.installDrive({ drive: "tesseract" })).rejects.toMatchObject({
      message: expect.stringContaining("tier-5"),
    });
  });

  it("jumps multiple warp levels and capacity rungs in one mutation (#587)", async () => {
    const w = await shipWorld({ credits: 5_000_000, xp: STARNAV_GATE(5) });
    await w.caller.ship.buy({ classKey: "corestar_freighter" }); // tier 2

    const yard = await w.caller.ship.shipyard();
    expect(yard.driveLadders?.warp?.map((s) => s.level)).toEqual(
      expect.arrayContaining([1, 2, 3])
    );

    // Install L1 then jump L1 → L3 in one call (two steps: 30k + 45k).
    await w.caller.ship.installDrive({ drive: "warp" });
    const jump = await w.caller.ship.installDrive({ drive: "warp", toLevel: 3 });
    expect(jump).toMatchObject({ level: 3, cost: 30_000 + 45_000 });

    // Capacity: jump holds 0 → 3 in one mutation.
    const holdLadder = yard.upgrades.holds.tiers.filter((t) => t.gain > 0).slice(0, 3);
    expect(holdLadder.length).toBe(3);
    const holdJump = await w.caller.ship.upgrade({
      stat: "holds",
      toTier: holdLadder[2]!.tier,
    });
    expect(holdJump.tier).toBe(holdLadder[2]!.tier);
    expect(holdJump.gain).toBe(holdLadder.reduce((n, t) => n + t.gain, 0));
    expect(holdJump.cost).toBe(holdLadder.reduce((n, t) => n + t.cost, 0));
  });

  it("StarNav fails CLOSED when the catalog has no gate for the next level", async () => {
    const w = await shipWorld({ credits: 5_000_000, xp: 10_000_000 });
    await w.caller.ship.installDrive({ drive: "starnav" }); // L1 via the real catalog
    const short = {
      ...DEFAULT_SHIP_CATALOG,
      drives: { ...DEFAULT_SHIP_CATALOG.drives, starnav: { ...DEFAULT_SHIP_CATALOG.drives.starnav, xpGates: [STARNAV_GATE(1)] } },
    };
    // The bug: `player.xp < undefined` is false, so a missing gate let L2 through.
    await expect(
      installOrUpgradeDrive(db, { playerId: w.playerId, drive: "starnav", catalog: short, curve: DEFAULT_PROGRESSION_CONFIG.curve })
    ).rejects.toMatchObject({ code: "DRIVE_GATE", message: expect.stringContaining("no XP gate") });
  });

  it("a captain past the tesseract gate in a tier-5 hull CAN install one (2026-08-04 unobtainability fix)", async () => {
    // The bug: the catalog's own gate read `minLevel: 100` against a curve
    // whose maxLevel is 50, and repos/ship.ts enforces it — so past the
    // progression gate and past the tier-5 hull gate, the drive still
    // refused, forever, for everyone. Nothing tested the far side of both
    // gates, so nobody saw it. This walks all the way through.
    const tessXp = xpForLevel(GATE("upgrade", "tesseract"), DEFAULT_PROGRESSION_CONFIG.curve);
    const w = await shipWorld({ credits: 20_000_000, xp: tessXp });
    const t5 = DEFAULT_SHIP_CATALOG.classes.find((c) => c.tier === 5 && c.cost > 0 && !c.epic)!;
    await db
      .update(ships)
      .set({ classKey: t5.key })
      .where(and(eq(ships.playerId, w.playerId), eq(ships.active, true)));

    const result = await w.caller.ship.installDrive({ drive: "tesseract" });
    expect(result.cost).toBe(DEFAULT_SHIP_CATALOG.drives.tesseract.installCost);
    expect(result.ship.tech.tesseract.installed).toBe(true);
    // Idempotence is still refused — one drive per hull.
    await expect(w.caller.ship.installDrive({ drive: "tesseract" })).rejects.toMatchObject({
      message: expect.stringContaining("already installed"),
    });
  });
});

describe("ship.rename / ship.repair", () => {
  it("renames for 1000 credits with entity-name rules", async () => {
    const w = await shipWorld({ credits: 5_000 });
    const renamed = await w.caller.ship.rename({ name: "  Fast   Freddy " });
    expect(renamed.ship.name).toBe("Fast Freddy");
    expect(renamed.player.credits).toBe(4_000);
    // v2.0.7: the charge rides the response — the client toast quotes it
    // (reading a missing cost used to report a false "Rename Failed").
    expect(renamed.cost).toBe(DEFAULT_SHIP_CATALOG.renameCost);
    await expect(w.caller.ship.rename({ name: "x" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("repairs to max at repair-service ports, wallet then bank, 200 floor", async () => {
    const w = await shipWorld({ credits: 250 });
    // Damage the starter: 15 shields → 5 (missing 10 × 5cr = 50 → floor 200).
    const { ships: garage } = await w.caller.ship.garage();
    await db.update(ships).set({ shields: 5 }).where(eq(ships.id, garage[0]!.id));
    await db.update(players).set({ xp: 250_000, level: 50, credits: 150, bankCredits: 100 }).where(eq(players.id, w.playerId));

    const result = await w.caller.ship.repair();
    expect(result.cost).toBe(200);
    expect(result.ship.shields).toBe(15);
    expect(result.player.credits).toBe(0); // wallet drained first…
    expect(result.player.bankCredits).toBe(50); // …bank covers the rest, no fee
    // v2.0.7: real per-stat deltas ride the response (the client modal was
    // always claiming "already at full strength").
    expect(result.repaired).toEqual({ shields: 10, fighters: 0, torps: 0, hull: 0 });
  });

  it("repairing an undamaged ship costs nothing", async () => {
    const w = await shipWorld();
    const untouched = await w.caller.ship.repair();
    expect(untouched.cost).toBe(0);
    expect(untouched.repaired).toEqual({ shields: 0, fighters: 0, torps: 0, hull: 0 });
  });

  it("repair restores hull too and reports the hull delta (v2.0.7)", async () => {
    const w = await shipWorld({ credits: 50_000 });
    const { ships: garage } = await w.caller.ship.garage();
    const starter = garage[0]!;
    await db.update(ships).set({ hull: 1 }).where(eq(ships.id, starter.id));
    const result = await w.caller.ship.repair();
    expect(result.ship.hull).toBe(starter.maxStats.hull);
    expect(result.repaired.hull).toBe(starter.maxStats.hull - 1);
    expect(result.cost).toBeGreaterThan(0);
  });

  /**
   * 2026-08-04 balance ruling: repair is damage control, NOT a resupply —
   * a "repair to full" made ship.restock dead code and munitions near-free.
   */
  it("repair leaves fighters and torpedoes untouched — munitions come from ship.restock", async () => {
    const w = await shipWorld({ credits: 500_000 });
    const { ships: garage } = await w.caller.ship.garage();
    // A hull with real bays (the SS Starter carries none) — stripped bare.
    await db
      .update(ships)
      .set({ classKey: "patrol_corvette", shields: 0, hull: 1, fighters: 0, torps: 0 })
      .where(eq(ships.id, garage[0]!.id));
    const { ships: rearmed } = await w.caller.ship.garage();
    const max = rearmed[0]!.maxStats;
    expect(max.fighters).toBeGreaterThan(0);

    const result = await w.caller.ship.repair();
    expect(result.ship.shields).toBe(max.shields);
    expect(result.ship.hull).toBe(max.hull);
    expect(result.ship.fighters).toBe(0); // bays stay empty
    expect(result.ship.torps).toBe(0);
    expect(result.repaired.fighters).toBe(0);
    expect(result.repaired.torps).toBe(0);
    // …and the bill never charged for them either.
    expect(result.cost).toBe(
      Math.max(
        DEFAULT_SHIP_CATALOG.repair.minCost,
        max.shields * DEFAULT_SHIP_CATALOG.repair.perShield + (max.hull - 1) * DEFAULT_SHIP_CATALOG.repair.perHull
      )
    );

    // Restock is alive again: the bays refill only when you pay for them.
    const restocked = await w.caller.ship.restock({ fighters: 5, torps: 2 });
    expect(restocked.bought).toEqual({ fighters: 5, torps: 2 });
  });
});
