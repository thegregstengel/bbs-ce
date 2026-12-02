/**
 * Factions module (spec v1.0 §7) — clamp path, benefits (the wired §4
 * service discount), standing earn/bleed/decay, ranks. Over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  npcs,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  sectorVisits,
  seedBountyConfig,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  applyAlignmentDeed,
  decayStanding,
  factionServiceMultiplier,
  initialPortStock,
  minBuyMultiplier,
  standingRank,
} from "@bbs/domain";
import { runStandingDecay } from "@bbs/jobs";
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

async function factionWorld() {
  const id = `fac-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 4, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2, 3].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
  );
  const mk = async (archetypeKey: string, sectorNumber = 0) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber, name: archetypeKey, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  await mk("federation"); // repair service + faction port (sector 0)
  return { id, mk };
}

async function enroll(galaxyId: string, alignment = 0, patch: Record<string, unknown> = {}) {
  const uid = `fac-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Fac ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 500_000, alignment, ...patch })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "fac-tests");
  await seedShipCatalog(db, "fac-tests");
});

describe("domain axes", () => {
  it("alignment clamps on write; benefits curve caps at 5%; ranks ladder correctly", () => {
    expect(applyAlignmentDeed(990, 250)).toBe(1000);
    expect(applyAlignmentDeed(-990, -250)).toBe(-1000);
    // Own-faction discount: Paragon at a fed port pays 5% less; wrong side pays full.
    expect(factionServiceMultiplier(900, "federation")).toBe(0.95);
    expect(factionServiceMultiplier(900, "pirate")).toBe(1);
    expect(factionServiceMultiplier(0, "federation")).toBe(1);
    expect(standingRank("federation", 999)).toBe("Cadet");
    expect(standingRank("federation", 1_000)).toBe("Lieutenant");
    expect(standingRank("guild", 10_000)).toBe("Magnate");
    expect(decayStanding(1_000)).toBe(990); // 1%/day
  });
});

describe("§7.4 the wired service discount (v1's dead leg)", () => {
  it("a Paragon pays 5% less for repairs at a federation port; a neutral pays full", async () => {
    const w = await factionWorld();
    const paragon = await enroll(w.id, 900);
    const neutral = await enroll(w.id, 0);

    for (const who of [paragon, neutral]) {
      const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, who.playerId), eq(ships.active, true)));
      await db.update(ships).set({ shields: 0 }).where(eq(ships.id, ship!.id)); // 15 missing → base cost 200 floor
    }
    const fullPrice = (await neutral.caller.ship.repair()).cost;
    const discounted = (await paragon.caller.ship.repair()).cost;
    expect(discounted).toBe(Math.round(fullPrice * 0.95));
  });
});

describe("standing earn + decay", () => {
  it("killing a pirate NPC earns federation standing (+15×tier); trade earns guild; decay ticks 1%", async () => {
    const w = await factionWorld();
    const hunter = await enroll(w.id, 0);
    await db
      .update(ships)
      .set({ fighters: 300, shields: 300, torps: 30 })
      .where(and(eq(ships.playerId, hunter.playerId), eq(ships.active, true)));
    const [npc] = await db
      .insert(npcs)
      .values({ galaxyId: w.id, name: "Standing Pirate", npcType: "PIRATE", tier: 3, sectorNumber: 0, stats: { fighters: 1, shields: 1, torps: 0 } })
      .returning();
    let killed = false;
    for (let i = 0; i < 10 && !killed; i++) {
      const fight = await hunter.caller.combat.initiate({ npcId: npc!.id, allowRetreat: false });
      killed = fight.target.killed;
      if (!killed) {
        // winProb clamps at 95% — a loss can disable; harness-repair and retry.
        await db
          .update(ships)
          .set({ fighters: 300, shields: 300, torps: 30, hull: 300 })
          .where(and(eq(ships.playerId, hunter.playerId), eq(ships.active, true)));
      }
    }
    expect(killed).toBe(true);
    let [row] = await db.select().from(players).where(eq(players.id, hunter.playerId));
    expect((row!.standing as Record<string, number>).federation).toBe(45); // 15 × tier 3

    // Guild: one honest buy leg = +1.
    const [port] = await db.select().from(ports).where(eq(ports.galaxyId, w.id));
    await hunter.caller.trade.buy({ portId: port!.id, commodity: "fuel", units: 1 });
    [row] = await db.select().from(players).where(eq(players.id, hunter.playerId));
    expect((row!.standing as Record<string, number>).guild).toBe(1);

    // Decay: 1%/day, floored.
    await db.update(players).set({ standing: { federation: 1_000, guild: 50 } }).where(eq(players.id, hunter.playerId));
    await runStandingDecay(db, w.id);
    [row] = await db.select().from(players).where(eq(players.id, hunter.playerId));
    expect(row!.standing).toEqual({ federation: 990, guild: 49 });
  });

  it("guild standing discounts BUYS only — sells untouched (round-trip invariant holds)", async () => {
    const w = await factionWorld();
    const rookie = await enroll(w.id, 0);
    const magnate = await enroll(w.id, 0);
    await db.update(players).set({ standing: { guild: 1_000 } }).where(eq(players.id, magnate.playerId));

    const [port] = await db.select().from(ports).where(eq(ports.galaxyId, w.id));
    const [fuelStock] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, port!.id), eq(portStock.commodity, "fuel")));
    const resetStock = () =>
      db
        .update(portStock)
        .set({ stock: fuelStock!.stock, pressure: 0, lastTradeAt: null })
        .where(and(eq(portStock.portId, port!.id), eq(portStock.commodity, "fuel")));

    const rookieBuy = await rookie.caller.trade.buy({ portId: port!.id, commodity: "fuel", units: 10 });
    await resetStock();
    const magnateBuy = await magnate.caller.trade.buy({ portId: port!.id, commodity: "fuel", units: 10 });
    // Saturated guild standing lands on the round-trip floor (v2.0.8): a raw
    // 10% off would have matched the market's 0.9 sellFactor exactly, leaving
    // a same-port round trip break-even before fees.
    expect(magnateBuy.totals.unitPrice).toBe(Math.max(1, Math.floor(rookieBuy.totals.unitPrice * minBuyMultiplier(1))));
    expect(magnateBuy.totals.unitPrice).toBeLessThan(rookieBuy.totals.unitPrice);

    // Sell side identical for both — the round-trip-loses invariant stays.
    await resetStock();
    const rookieSell = await rookie.caller.trade.sell({ portId: port!.id, commodity: "fuel", units: 10 });
    await resetStock();
    const magnateSell = await magnate.caller.trade.sell({ portId: port!.id, commodity: "fuel", units: 10 });
    expect(magnateSell.totals.unitPrice).toBe(rookieSell.totals.unitPrice);
  });

  it("factions.me reports side, tier, benefits, and ranks", async () => {
    const w = await factionWorld();
    const rogue = await enroll(w.id, -620);
    await db.update(players).set({ standing: { pirate: 2_600 } }).where(eq(players.id, rogue.playerId));
    const me = await rogue.caller.factions.me();
    expect(me).toMatchObject({
      side: "pirate",
      tier: "Villain",
      benefits: { combatBonus: 0.03, serviceDiscount: 0.03 },
    });
    expect(me.standings.pirate!).toEqual({ value: 2_600, rank: "First Mate" });
    expect(me.standings.guild!.rank).toBe("Peddler");
  });
});

describe("§4 the alignment price band — one pricing path, shown in quotes", () => {
  it("paragon buys at 80% at a fed port; scourge pays 150% and sells at the inverse; quotes match the tx", async () => {
    const w = await factionWorld();
    const neutral = await enroll(w.id, 0);
    const paragon = await enroll(w.id, 1_000);
    const scourge = await enroll(w.id, -1_000);

    const [port] = await db.select().from(ports).where(eq(ports.galaxyId, w.id));
    const [fuelStock] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, port!.id), eq(portStock.commodity, "fuel")));
    const resetStock = () =>
      db
        .update(portStock)
        .set({ stock: fuelStock!.stock, pressure: 0, lastTradeAt: null })
        .where(and(eq(portStock.portId, port!.id), eq(portStock.commodity, "fuel")));

    // Quotes carry the pricing block (factions §4: shown in quotes).
    const neutralQuote = await neutral.caller.trade.port({ portId: port!.id });
    const paragonQuote = await paragon.caller.trade.port({ portId: port!.id });
    const scourgeQuote = await scourge.caller.trade.port({ portId: port!.id });
    // The friendly band lands on the round-trip floor (v2.0.8) — a combined
    // buy multiplier under the market's sellFactor was a same-port printer.
    const floorPct = Math.round((minBuyMultiplier(1) - 1) * 100);
    expect(neutralQuote.pricing).toMatchObject({ portFaction: "federation", alignmentPct: 0, guildPct: 0, combinedPct: 0 });
    expect(paragonQuote.pricing).toMatchObject({ portFaction: "federation", alignmentPct: floorPct, combinedPct: floorPct });
    expect(scourgeQuote.pricing).toMatchObject({ portFaction: "federation", alignmentPct: 50, sellPct: -33 });

    // Executed prices carry the SAME modifiers as the quotes.
    const neutralBuy = await neutral.caller.trade.buy({ portId: port!.id, commodity: "fuel", units: 10 });
    const engineUnit = neutralBuy.totals.unitPrice;
    expect(neutralQuote.commodities.find((c) => c.commodity === "fuel")!.buyPrice).toBe(engineUnit);
    await resetStock();
    const paragonBuy = await paragon.caller.trade.buy({ portId: port!.id, commodity: "fuel", units: 10 });
    // What you see is what you pay, the discount is real, and it can never
    // dip to or below what the same port pays for the same unit.
    const paragonFuel = paragonQuote.commodities.find((c) => c.commodity === "fuel")!;
    expect(paragonBuy.totals.unitPrice).toBe(paragonFuel.buyPrice);
    expect(paragonBuy.totals.unitPrice).toBeLessThan(engineUnit);
    expect(paragonBuy.totals.unitPrice).toBeGreaterThan(paragonFuel.sellPrice);
    await resetStock();
    const scourgeBuy = await scourge.caller.trade.buy({ portId: port!.id, commodity: "fuel", units: 10 });
    expect(scourgeBuy.totals.unitPrice).toBe(Math.max(1, Math.floor(engineUnit * 1.5)));

    // Sell side: hostile penalized, friendly NOT boosted (round-trip doctrine).
    await resetStock();
    const neutralSell = await neutral.caller.trade.sell({ portId: port!.id, commodity: "fuel", units: 10 });
    await resetStock();
    const paragonSell = await paragon.caller.trade.sell({ portId: port!.id, commodity: "fuel", units: 10 });
    expect(paragonSell.totals.unitPrice).toBe(neutralSell.totals.unitPrice);
    await resetStock();
    const scourgeSell = await scourge.caller.trade.sell({ portId: port!.id, commodity: "fuel", units: 10 });
    expect(scourgeSell.totals.unitPrice).toBe(Math.max(1, Math.floor(neutralSell.totals.unitPrice * (1 / 1.5))));
  });

  it("the merchant exchange never alignment-prices", async () => {
    const w = await factionWorld();
    const exchange = await w.mk("merchant_exchange", 1);
    const scourge = await enroll(w.id, -1_000);
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, scourge.playerId));
    const quote = await scourge.caller.trade.port({ portId: exchange.id });
    expect(quote.pricing).toMatchObject({ portFaction: "neutral", alignmentPct: 0, combinedPct: 0, sellPct: 0 });
  });
});

describe("§4 docking gates — capitals deny wrong-side hostiles; the exchange is open", () => {
  it("stardock denies < -300 (queries AND mutations); pirate haven denies > +300; boundary docks", async () => {
    const w = await factionWorld();
    const stardock = await w.mk("stardock", 1);
    const haven = await w.mk("pirate_haven", 2);

    const rogue = await enroll(w.id, -400);
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, rogue.playerId));
    await expect(rogue.caller.trade.port({ portId: stardock.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("denies you docking"),
    });
    await expect(rogue.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(rogue.caller.ship.repair()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // -300 exactly still docks (threshold is exclusive).
    const borderline = await enroll(w.id, -300);
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, borderline.playerId));
    await expect(borderline.caller.trade.port({ portId: stardock.id })).resolves.toBeTruthy();

    // The mirror: a +400 lawman is barred from the pirate haven.
    const lawman = await enroll(w.id, 400);
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, lawman.playerId));
    await expect(lawman.caller.trade.port({ portId: haven.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("denies you docking"),
    });
  });

  it("the merchant exchange docks BOTH extremes", async () => {
    const w = await factionWorld();
    const exchange = await w.mk("merchant_exchange", 3);
    for (const alignment of [1_000, -1_000]) {
      const extremist = await enroll(w.id, alignment);
      await db.update(players).set({ sectorNumber: 3 }).where(eq(players.id, extremist.playerId));
      await expect(extremist.caller.trade.port({ portId: exchange.id })).resolves.toBeTruthy();
    }
  });
});

describe("§14 arrest-at-dock", () => {
  it("wallet covers the warrant: seized from WALLET ONLY, bounty cleared, public feed, next dock proceeds", async () => {
    const w = await factionWorld();
    const stardock = await w.mk("stardock", 1);
    const outlaw = await enroll(w.id, 0, { credits: 10_000, bankCredits: 7_000 });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, outlaw.playerId));
    await db.insert(bounties).values({
      galaxyId: w.id,
      targetPlayerId: outlaw.playerId,
      source: "federation",
      amount: 6_000,
    });

    // The wanted UI sees it first.
    const me = await outlaw.caller.factions.me();
    expect(me.wantedBy).toEqual([{ faction: "federation", amount: 6_000 }]);

    // The dock attempt IS the arrest — this action is blocked...
    await expect(outlaw.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("seized"),
    });
    // ...the seizure committed (wallet only — the bank is NEVER touched)...
    const [after] = await db.select().from(players).where(eq(players.id, outlaw.playerId));
    expect(after!.credits).toBe(4_000);
    expect(after!.bankCredits).toBe(7_000);
    const [bounty] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, outlaw.playerId));
    expect(bounty!.status).toBe("paid_off");
    // ...the galaxy heard about it...
    const feed = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "PlayerArrestedAtDock")));
    expect(feed).toHaveLength(1);
    expect(feed[0]!.playerId).toBeNull(); // public
    expect(feed[0]!.payload).toMatchObject({ faction: "federation", amount: 6_000 });
    // ...and the NEXT dock proceeds clean.
    await expect(outlaw.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 })).resolves.toBeTruthy();
    expect((await outlaw.caller.factions.me()).wantedBy).toEqual([]);
  });

  it("wallet short: DOCKING_DENIED_BOUNTY, nothing seized, warrant stays live", async () => {
    const w = await factionWorld();
    const stardock = await w.mk("stardock", 1);
    const broke = await enroll(w.id, 0, { credits: 500, bankCredits: 50_000 });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, broke.playerId));
    await db.insert(bounties).values({
      galaxyId: w.id,
      targetPlayerId: broke.playerId,
      source: "federation",
      amount: 6_000,
    });
    await expect(broke.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("warrant"),
    });
    const [after] = await db.select().from(players).where(eq(players.id, broke.playerId));
    expect(after!.credits).toBe(500); // nothing seized — the bank buys no freedom
    expect(after!.bankCredits).toBe(50_000);
    const [bounty] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, broke.playerId));
    expect(bounty!.status).toBe("active");
  });

  it("a FAR capital's portId cannot arrest remotely: rejected not-here, nothing seized, no feed", async () => {
    const w = await factionWorld();
    const stardock = await w.mk("stardock", 1);
    const outlaw = await enroll(w.id, 0, { credits: 10_000 });
    // The outlaw sits in sector 0 (federation port) — nowhere near Stardock.
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "federation", amount: 6_000 });
    for (const call of [
      () => outlaw.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 }),
      () => outlaw.caller.trade.sell({ portId: stardock.id, commodity: "fuel", units: 1 }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("sector") });
    }
    const [after] = await db.select().from(players).where(eq(players.id, outlaw.playerId));
    expect(after!.credits).toBe(10_000);
    const [bounty] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, outlaw.playerId));
    expect(bounty!.status).toBe("active");
    const feed = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "PlayerArrestedAtDock")));
    expect(feed).toHaveLength(0);
  });

  it("the pirate haven arrests on SYNDICATE warrants", async () => {
    const w = await factionWorld();
    const haven = await w.mk("pirate_haven", 2);
    const snitch = await enroll(w.id, 0, { credits: 9_000 });
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, snitch.playerId));
    await db.insert(bounties).values({
      galaxyId: w.id,
      targetPlayerId: snitch.playerId,
      source: "pirate_syndicate",
      amount: 3_000,
    });
    await expect(snitch.caller.trade.buy({ portId: haven.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("seized"),
    });
    const [after] = await db.select().from(players).where(eq(players.id, snitch.playerId));
    expect(after!.credits).toBe(6_000);
  });
});

describe("player.me factionSide — the one side answer clients read", () => {
  it("derives the side server-side via factionSideOf (memberAlignment)", async () => {
    const w = await factionWorld();
    const fed = await enroll(w.id, 900);
    const pirate = await enroll(w.id, -900);
    const neutral = await enroll(w.id, 100);
    expect((await fed.caller.player.me()).enrollment!.factionSide).toBe("federation");
    expect((await pirate.caller.player.me()).enrollment!.factionSide).toBe("pirate");
    expect((await neutral.caller.player.me()).enrollment!.factionSide).toBe("neutral");
  });
});

describe("§4 service discounts beyond repair — hulls, upgrades, restock", () => {
  it("a paragon pays 5% less for hulls and stat upgrades at a fed yard; a neutral pays full", async () => {
    const w = await factionWorld();
    // Hulls/upgrades/drives need a `shipyard`-service port (soldAt ≡ shipyard
    // service, open item #10) — the Federation Port in sector 0 repairs only.
    await w.mk("stardock", 0);
    const paragon = await enroll(w.id, 900);
    const neutral = await enroll(w.id, 0);

    // Hull purchase: nebula_merchant lists 4,500 (neutral −10%, #367) — the paragon's yard quotes 4,275.
    const paragonYard = await paragon.caller.ship.shipyard();
    expect(paragonYard.hulls.find((h) => h.key === "nebula_merchant")!.cost).toBe(4_275);
    const pBuy = await paragon.caller.ship.buy({ classKey: "nebula_merchant" });
    const nBuy = await neutral.caller.ship.buy({ classKey: "nebula_merchant" });
    const pCredits = 500_000 - (pBuy.player.credits as number);
    const nCredits = 500_000 - (nBuy.player.credits as number);
    expect(nCredits).toBe(4_500);
    expect(pCredits).toBe(4_275);

    // Stat upgrade: same tier, 5% off for the paragon.
    const pUp = await paragon.caller.ship.upgrade({ stat: "holds" });
    const nUp = await neutral.caller.ship.upgrade({ stat: "holds" });
    expect(pUp.cost).toBe(Math.round(nUp.cost * 0.95));
  });

  it("drive quotes on the shipyard wire carry the discount and match the charge", async () => {
    const w = await factionWorld();
    await w.mk("stardock", 0);
    const paragon = await enroll(w.id, 900);
    const neutral = await enroll(w.id, 0);
    const nYard = await neutral.caller.ship.shipyard();
    const pYard = await paragon.caller.ship.shipyard();
    const base = DEFAULT_SHIP_CATALOG.drives.starnav.installCost;
    expect(nYard.drivePrices.starnav).toEqual({ level: 1, cost: base });
    expect(pYard.drivePrices.starnav).toEqual({ level: 1, cost: Math.round(base * 0.95) });
    expect(pYard.drivePrices.tesseract!.cost).toBe(Math.round(DEFAULT_SHIP_CATALOG.drives.tesseract.installCost * 0.95));

    const installed = await paragon.caller.ship.installDrive({ drive: "starnav" });
    expect(installed.cost).toBe(pYard.drivePrices.starnav!.cost);
    expect(500_000 - (installed.player.credits as number)).toBe(pYard.drivePrices.starnav!.cost);

    // After install the quote advances to the next level's (discounted) price.
    const next = (await paragon.caller.ship.shipyard()).drivePrices.starnav!;
    expect(next).toEqual({ level: 2, cost: Math.round(2 * DEFAULT_SHIP_CATALOG.drives.starnav.upgradeCostPerLevel * 0.95) });
  });

  it("restock bays honor the discount at a capital", async () => {
    const w = await factionWorld();
    await w.mk("stardock", 1);
    const paragon = await enroll(w.id, 900);
    const neutral = await enroll(w.id, 0);
    for (const who of [paragon, neutral]) {
      // The starter carries no fighter bays — take a war hull first (at the
      // stardock: the sector-0 Federation Port runs no shipyard).
      await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, who.playerId));
      await who.caller.ship.buy({ classKey: "patrol_corvette" });
      await db
        .update(ships)
        .set({ fighters: 0 })
        .where(and(eq(ships.playerId, who.playerId), eq(ships.active, true)));
    }
    const nRestock = await neutral.caller.ship.restock({ fighters: 10, torps: 0 });
    const pRestock = await paragon.caller.ship.restock({ fighters: 10, torps: 0 });
    expect(nRestock.cost).toBe(750); // 10 × 75
    expect(pRestock.cost).toBe(Math.round(750 * 0.95));
  });
});

describe("#352 wanted status", () => {
  it("per faction: warrant, heat, next √ step, shoot-on-sight, where to settle, refusal, no decay", async () => {
    await seedBountyConfig(db, "fac-tests");
    const w = await factionWorld();
    await w.mk("stardock", 1);
    await w.mk("pirate_haven", 2);
    // Deep pirate: Stardock refuses them; they have been to sector 1 but never to 2.
    const outlaw = await enroll(w.id, -1_000, {
      credits: 10_000,
      stats: { federationKills: 2, traderRobberies: 1, pirateKills: 4, pirateHeatPaid: 4 },
    });
    await db.insert(sectorVisits).values({ playerId: outlaw.playerId, sectorNumber: 1 }).onConflictDoNothing();
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "federation", amount: 6_000 });

    const me = await outlaw.caller.factions.me();
    expect(me.wantedStatus).toHaveLength(1); // pirate heat fully settled + no warrant → no row
    expect(me.wantedStatus![0]).toMatchObject({
      faction: "federation",
      bountyAmount: 6_000,
      heat: 3,
      next: { heat: 4, amountByTier: [1_000, 2_000, 4_000, 8_000, 16_000] },
      shootOnSight: true,
      settleAt: { portName: "stardock", sectorNumber: 1, refusesDocking: true, settleAllowedWhenRefused: true, arrestOnDock: true },
      decays: true, // #415 — heat cools (no clock stamped here, so no next step yet)
      nextDecayAt: null,
    });

    // Heat without a live warrant (a hunter collected it): the row stays, no
    // shoot-on-sight; an unvisited capital keeps its sector hidden.
    await db.update(players).set({ stats: { pirateKills: 1 } }).where(eq(players.id, outlaw.playerId));
    await db.update(bounties).set({ status: "collected" }).where(eq(bounties.targetPlayerId, outlaw.playerId));
    const after = await outlaw.caller.factions.me();
    expect(after.wantedStatus).toHaveLength(1);
    expect(after.wantedStatus![0]).toMatchObject({
      faction: "pirate",
      bountyAmount: 0,
      heat: 1,
      shootOnSight: false,
      settleAt: { sectorNumber: null, refusesDocking: false, arrestOnDock: false },
    });
  });
});
