/**
 * Limpet tracker + scanner-sweep integration tests (design signed 2026-07-14)
 * over real Postgres: plant → latch → track → sweep lifecycle, latch
 * exceptions (cloak / immunity / corp), the per-player cap, expiry, and the
 * StarNav-gated deployables scan.
 *
 * World: 0 (fed_core) - 1 - 2 (stardock: shipyard + drives) - 3 (fed_space),
 * plus 1 - 4 - 5 (middle, deployable) and a wormhole 5 → 4.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  hazards,
  limpets,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedLimpetConfig,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  wormholes,
  type Db,
} from "@bbs/db";
import { DEFAULT_LIMPET_CONFIG, DEFAULT_MARKET_CATALOG, DEFAULT_ORDNANCE_CATALOG, initialPortStock } from "@bbs/domain";
import { runOrdnanceDecay } from "@bbs/jobs";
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

async function limpetWorld() {
  const id = `lmp-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  const region = (n: number) => (n === 0 ? ("fed_core" as const) : n === 3 ? ("fed_space" as const) : ("middle" as const));
  await db.insert(sectors).values([0, 1, 2, 3, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: region(n) })));
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3), ...both(1, 4), ...both(4, 5)]);
  const stardock = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [dock] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 2, name: "Dock", archetype: "stardock" }).returning();
  await db.insert(portStock).values(initialPortStock(stardock, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: dock!.id, ...r })));
  const [wh] = await db
    .insert(wormholes)
    .values({ galaxyId: id, fromSector: 5, toSector: 4, bidirectional: false, stable: true })
    .returning();
  return { id, wormholeId: wh!.id };
}

async function enroll(galaxyId: string, sector = 4, credits = 200_000) {
  const uid = `lmp-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Lmp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  // v1 buy-then-carry: deploys consume inventory — stock the hold for tests.
  await db
    .update(players)
    .set({
      xp: 250_000,
      level: 50,
      credits,
      sectorNumber: sector,
      inventory: { limpet_tracker: 20, proximity_mine: 100, sentry_drone: 20 },
    })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, handle: player.handle };
}

async function activeShipOf(playerId: string) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return ship!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "lmp-tests");
  await seedShipCatalog(db, "lmp-tests");
  await seedOrdnanceCatalog(db, "lmp-tests");
  await seedLimpetConfig(db, "lmp-tests");
});

describe("limpets.plant", () => {
  it("consumes ONE Limpet Tracker item (no credit charge), costs 0 turns, breaks the cloak, and enforces the cap", async () => {
    const w = await limpetWorld();
    const a = await enroll(w.id, 4, 50_000);
    await db
      .update(players)
      .set({ cloakedUntil: new Date(Date.now() + 3_600_000), inventory: { limpet_tracker: 1 } })
      .where(eq(players.id, a.playerId));

    const result = await a.caller.limpets.plant();
    expect(result.remaining).toBe(0);
    expect(result.player.credits).toBe(50_000); // planting charges NOTHING
    expect(result.player.turns).toBe(250); // 0 turns
    expect(result.limpet.sectorNumber).toBe(4);
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(row!.cloakedUntil).toBeNull(); // deploying drops the cloak
    expect((row!.inventory as Record<string, number>).limpet_tracker).toBe(0);

    // Empty hold: credits (even a rich bank) do not rescue the plant.
    await db.update(players).set({ credits: 1_000_000, bankCredits: 1_000_000 }).where(eq(players.id, a.playerId));
    await expect(a.caller.limpets.plant()).rejects.toMatchObject({
      message: expect.stringContaining("Supply shop"),
    });
    expect((await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits).toBe(1_000_000);

    // Cap: 10 live limpets per player per galaxy (planted + attached).
    await db.update(players).set({ inventory: { limpet_tracker: 20 } }).where(eq(players.id, a.playerId));
    for (let i = 0; i < DEFAULT_LIMPET_CONFIG.maxPerPlayer - 1; i++) await a.caller.limpets.plant();
    await expect(a.caller.limpets.plant()).rejects.toMatchObject({ message: expect.stringContaining("at most 10") });
  });

  it("respects the mines no-deploy zones", async () => {
    const w = await limpetWorld();
    const a = await enroll(w.id, 3); // fed_space
    await expect(a.caller.limpets.plant()).rejects.toMatchObject({
      message: expect.stringContaining("protected space"),
    });
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, a.playerId)); // stardock sector
    await expect(a.caller.limpets.plant()).rejects.toMatchObject({
      message: expect.stringContaining("Starport"),
    });
  });

  it("an IMMUNE captain cannot plant — aggressor immunity (pvpGates) covers trackers too", async () => {
    const w = await limpetWorld();
    const a = await enroll(w.id);
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 3_600_000), inventory: { limpet_tracker: 1 } })
      .where(eq(players.id, a.playerId));
    await expect(a.caller.limpets.plant()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("under immunity"),
    });
    // Nothing consumed.
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.inventory as Record<string, number>).limpet_tracker).toBe(1);
  });
});

describe("latch → track → sweep lifecycle", () => {
  it("latches SILENTLY on hostile entry, trails moves, and a paid sweep reveals the planter", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    await planter.caller.limpets.plant();

    // Target enters sector 4 → latch. No target-side event; owner pinged privately.
    const target = await enroll(w.id, 5, 100_000);
    const move = await target.caller.nav.move({ fromSector: 5, toSector: 4 });
    expect(move.encounter).toBeNull(); // silent — nothing in the move report
    const targetShip = await activeShipOf(target.playerId);
    const [latched] = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(latched).toMatchObject({ state: "attached", targetPlayerId: target.playerId, targetShipId: targetShip.id, lastKnownSector: 4 });
    expect(latched!.expiresAt).not.toBeNull();

    const targetEvents = await db.select().from(outboxEvents).where(eq(outboxEvents.playerId, target.playerId));
    expect(targetEvents.filter((e) => e.eventType === "LimpetAttached")).toHaveLength(0);
    const ownerEvents = await db.select().from(outboxEvents).where(eq(outboxEvents.playerId, planter.playerId));
    expect(ownerEvents.filter((e) => e.eventType === "LimpetAttached")).toHaveLength(1);

    // Tracking: every subsequent move updates lastKnownSector — even cloaked.
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, target.playerId));
    await target.caller.nav.move({ fromSector: 4, toSector: 1 });
    const list = await planter.caller.limpets.list();
    expect(list.total).toBe(1);
    expect(list.attached[0]).toMatchObject({ targetShipClass: targetShip.classKey, lastKnownSector: 1 });

    // Sweep at the shipyard: flat 10k, removes all, reveals planter + plant sector.
    await target.caller.nav.move({ fromSector: 1, toSector: 2 });
    const before = (await db.select().from(players).where(eq(players.id, target.playerId)))[0]!;
    const sweep = await target.caller.ship.sweepLimpets();
    expect(sweep.cost).toBe(10_000);
    expect(sweep.player.credits).toBe(before.credits - 10_000);
    expect(sweep.swept).toEqual([{ planterHandle: planter.handle, plantedSector: 4 }]);
    expect(await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId))).toHaveLength(0);

    // Charged EVEN IF CLEAN (v1 semantics).
    const cleanSweep = await target.caller.ship.sweepLimpets();
    expect(cleanSweep.cost).toBe(10_000);
    expect(cleanSweep.swept).toEqual([]);
  });

  // #495: track and sweep share ONE key — the hull. Tracking used to follow
  // the PLAYER into any hull while the sweep scrubbed only the active one.
  it("a limpet stays on its hull: switch away → it does not follow; switch back → the sweep removes it", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    await planter.caller.limpets.plant();
    const target = await enroll(w.id, 5, 100_000);
    await target.caller.nav.move({ fromSector: 5, toSector: 4 }); // latch onto hull A
    const hullA = await activeShipOf(target.playerId);
    const [hullB] = await db
      .insert(ships)
      .values({ playerId: target.playerId, classKey: hullA.classKey, name: "Spare", active: false, holds: hullA.holds, shields: hullA.shields, fighters: hullA.fighters, torps: hullA.torps, hull: hullA.hull })
      .returning();

    await target.caller.nav.move({ fromSector: 4, toSector: 1 });
    await target.caller.nav.move({ fromSector: 1, toSector: 2 }); // the stardock — hulls switch here
    await target.caller.ship.switch({ shipId: hullB!.id });
    await target.caller.nav.move({ fromSector: 2, toSector: 1 }); // flying hull B
    const [parked] = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(parked).toMatchObject({ state: "attached", targetShipId: hullA.id, lastKnownSector: 2 }); // reports the hangar
    await target.caller.nav.move({ fromSector: 1, toSector: 2 });

    // Sweeping hull B is clean — the device is not on it.
    expect((await target.caller.ship.sweepLimpets()).swept).toEqual([]);
    expect(await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId))).toHaveLength(1);

    // Back on hull A: the next move reports again, and the sweep finds it.
    await target.caller.ship.switch({ shipId: hullA.id });
    await target.caller.nav.move({ fromSector: 2, toSector: 1 });
    const [trailing] = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(trailing!.lastKnownSector).toBe(1);
    await target.caller.nav.move({ fromSector: 1, toSector: 2 });
    const sweep = await target.caller.ship.sweepLimpets();
    expect(sweep.swept).toEqual([{ planterHandle: planter.handle, plantedSector: 4 }]);
    expect(await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId))).toHaveLength(0);
  });

  // #608: one limpet per planter per hull — dual plant in one sector latches
  // once; the spare stays planted; a re-entry does not stack a second attach.
  it("latches at most one tracker per planter on a hull; extras stay planted", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    await planter.caller.limpets.plant();
    await planter.caller.limpets.plant();
    const target = await enroll(w.id, 5, 100_000);
    await target.caller.nav.move({ fromSector: 5, toSector: 4 });
    const rows = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.state === "attached")).toHaveLength(1);
    expect(rows.filter((r) => r.state === "planted")).toHaveLength(1);

    // Leave and re-enter: the spare does NOT dual-latch onto the same hull.
    await target.caller.nav.move({ fromSector: 4, toSector: 5 });
    await target.caller.nav.move({ fromSector: 5, toSector: 4 });
    const after = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(after.filter((r) => r.state === "attached")).toHaveLength(1);
    expect(after.filter((r) => r.state === "planted")).toHaveLength(1);

    // Sweep scrubs the attached row and leaves the planted spare waiting.
    await target.caller.nav.move({ fromSector: 4, toSector: 1 });
    await target.caller.nav.move({ fromSector: 1, toSector: 2 });
    const sweep = await target.caller.ship.sweepLimpets();
    expect(sweep.swept).toEqual([{ planterHandle: planter.handle, plantedSector: 4 }]);
    const left = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(left).toHaveLength(1);
    expect(left[0]!.state).toBe("planted");
    expect(
      await db
        .select()
        .from(limpets)
        .where(and(eq(limpets.targetShipId, (await activeShipOf(target.playerId)).id), eq(limpets.state, "attached")))
    ).toHaveLength(0);
  });

  // ── Provenance (P1): the sweep told the SWEEPER every planter's name and
  // told the planters nothing at all. ──────────────────────────────────────
  it("tells every planter their tracker was swept — and by whom", async () => {
    const w = await limpetWorld();
    const one = await enroll(w.id, 4);
    await one.caller.limpets.plant();
    const two = await enroll(w.id, 4);
    await two.caller.limpets.plant();

    const target = await enroll(w.id, 5, 100_000);
    await target.caller.nav.move({ fromSector: 5, toSector: 4 }); // latch both planters (one each)
    await target.caller.nav.move({ fromSector: 4, toSector: 1 });
    await target.caller.nav.move({ fromSector: 1, toSector: 2 }); // the shipyard
    const sweep = await target.caller.ship.sweepLimpets();
    expect(sweep.swept).toHaveLength(2);
    // Scrub-all: no attached row remains on the active hull.
    expect(
      await db
        .select()
        .from(limpets)
        .where(and(eq(limpets.targetShipId, (await activeShipOf(target.playerId)).id), eq(limpets.state, "attached")))
    ).toHaveLength(0);

    // One event PER PLANTER (never one per limpet), naming the sweeper by id
    // AND handle — handles are renameable, so neither half stands alone.
    const first = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, one.playerId), eq(outboxEvents.eventType, "LimpetSwept")));
    expect(first).toHaveLength(1);
    expect(first[0]!.payload).toMatchObject({
      count: 1,
      sweeperPlayerId: target.playerId,
      sweeperHandle: target.handle,
      sectorNumber: 2, // where the sweep happened — the shipyard
    });
    expect(first[0]!.payload).not.toHaveProperty("corpId");

    const second = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, two.playerId), eq(outboxEvents.eventType, "LimpetSwept")));
    expect(second).toHaveLength(1);
    expect(second[0]!.payload).toMatchObject({ count: 1, sweeperPlayerId: target.playerId });

    // The sweeper keeps their own summary, unchanged.
    const summary = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, target.playerId), eq(outboxEvents.eventType, "LimpetsSwept")));
    expect(summary).toHaveLength(1);
    expect(summary[0]!.payload).toMatchObject({ removed: 2 });

    // A clean sweep finds nobody, so nobody is accused.
    await target.caller.ship.sweepLimpets();
    const after = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, one.playerId), eq(outboxEvents.eventType, "LimpetSwept")));
    expect(after).toHaveLength(1);
  });

  it("requires shipyard services to sweep", async () => {
    const w = await limpetWorld();
    const a = await enroll(w.id, 4);
    await expect(a.caller.ship.sweepLimpets()).rejects.toMatchObject({
      message: expect.stringContaining("No shipyard"),
    });
  });

  it("The Warrant (epic hull): limpets planted by its owner latch WITHOUT expiry and keep reporting", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    // The commission swaps the planter's active hull to The Warrant.
    await db
      .update(ships)
      .set({ classKey: "the_warrant" })
      .where(and(eq(ships.playerId, planter.playerId), eq(ships.active, true)));
    await planter.caller.limpets.plant();

    const target = await enroll(w.id, 5, 100_000);
    await target.caller.nav.move({ fromSector: 5, toSector: 4 });
    const [latched] = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(latched!.state).toBe("attached");
    expect(latched!.expiresAt).toBeNull(); // warrant_tracking: never expires

    // Null-expiry trackers still trail the carrier (tracking filter keeps them).
    await target.caller.nav.move({ fromSector: 4, toSector: 1 });
    expect((await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId)))[0]!.lastKnownSector).toBe(1);
    const list = await planter.caller.limpets.list();
    expect(list.attached[0]).toMatchObject({ lastKnownSector: 1, expiresAt: null });
  });

  it("latches on wormhole arrival too (arrival is arrival)", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    await planter.caller.limpets.plant();
    const target = await enroll(w.id, 5, 100_000);
    await target.caller.nav.wormhole({ wormholeId: w.wormholeId });
    const [latched] = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(latched).toMatchObject({ state: "attached", targetPlayerId: target.playerId, lastKnownSector: 4 });
  });

  it("latch exceptions: owner never; PvP-immune never; cloak-at-departure never; corp-mate YES", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    await planter.caller.limpets.plant();

    // Owner re-entry: no self-latch.
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, planter.playerId));
    await planter.caller.nav.move({ fromSector: 5, toSector: 4 });
    expect((await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId)))[0]!.state).toBe("planted");
    await db.update(players).set({ sectorNumber: 4 }).where(eq(players.id, planter.playerId));

    // PvP-immune entrant: passes clean.
    const immune = await enroll(w.id, 5, 100_000);
    await db.update(players).set({ pvpImmuneUntil: new Date(Date.now() + 60_000) }).where(eq(players.id, immune.playerId));
    await immune.caller.nav.move({ fromSector: 5, toSector: 4 });
    expect((await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId)))[0]!.state).toBe("planted");

    // Cloaked at departure: no presence to latch to.
    const ghost = await enroll(w.id, 5, 100_000);
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, ghost.playerId));
    await ghost.caller.nav.move({ fromSector: 5, toSector: 4 });
    expect((await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId)))[0]!.state).toBe("planted");

    // Corp-mate: deployables don't spare corp — latches.
    const { corp } = await planter.caller.corps.create({ name: `Lmp Corp ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(w.id, 5, 100_000);
    await mate.caller.corps.join({ corpId: corp.id });
    await mate.caller.nav.move({ fromSector: 5, toSector: 4 });
    const [latched] = await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId));
    expect(latched).toMatchObject({ state: "attached", targetPlayerId: mate.playerId });
  });

  it("attached limpets expire: hidden from the list, dropped by the tick, silent on sweep", async () => {
    const w = await limpetWorld();
    const planter = await enroll(w.id, 4);
    await planter.caller.limpets.plant();
    const target = await enroll(w.id, 5, 100_000);
    await target.caller.nav.move({ fromSector: 5, toSector: 4 });

    // Force-expire the latch.
    await db.update(limpets).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(limpets.ownerPlayerId, planter.playerId));
    const list = await planter.caller.limpets.list();
    expect(list.total).toBe(0);

    // Expired trackers stop reporting.
    await target.caller.nav.move({ fromSector: 4, toSector: 5 });
    expect((await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId)))[0]!.lastKnownSector).toBe(4);

    // The tick scrubs them.
    await runOrdnanceDecay(db, w.id, DEFAULT_ORDNANCE_CATALOG, { daily: false });
    expect(await db.select().from(limpets).where(eq(limpets.ownerPlayerId, planter.playerId))).toHaveLength(0);
  });

  it("self-destruct removes only YOUR limpet, without refund", async () => {
    const w = await limpetWorld();
    const a = await enroll(w.id, 4);
    const planted = await a.caller.limpets.plant();
    const creditsAfterPlant = planted.player.credits;

    const b = await enroll(w.id, 4);
    await expect(b.caller.limpets.destroy({ limpetId: planted.limpet.id })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const result = await a.caller.limpets.destroy({ limpetId: planted.limpet.id });
    expect(result.destroyed).toBe(true);
    expect((await a.caller.limpets.list()).total).toBe(0);
    expect((await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits).toBe(creditsAfterPlant); // no refund
  });
});

describe("nav.scan deployables sweep (Group A)", () => {
  it("gates deployables on StarNav: hint below level 2, kind+quantity (ownership hidden) at 2+; planted limpets never appear", async () => {
    const w = await limpetWorld();
    const miner = await enroll(w.id, 4, 1_000_000);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 12 });
    await miner.caller.ordnance.deploy({ kind: "sentry_drones", quantity: 3 });
    await miner.caller.limpets.plant(); // must NEVER show on any scan

    // Scanner without StarNav: sectors + hazards as before, no deployables.
    const blind = await enroll(w.id, 5, 1_000_000);
    const blindScan = await blind.caller.nav.scan({ radius: 1 });
    expect(blindScan.sensors).toMatchObject({ level: 0, detectionLevel: 2, deployablesVisible: false });
    expect(blindScan.sensors.hint).toContain("StarNav");
    for (const s of blindScan.sectors) expect(s.deployables).toBeNull();

    // StarNav 1: still below the detection level.
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, blind.playerId));
    await blind.caller.ship.buy({ classKey: "corestar_freighter" });
    await blind.caller.ship.installDrive({ drive: "starnav" }); // L1
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, blind.playerId));
    const l1 = await blind.caller.nav.scan({ radius: 1 });
    expect(l1.sensors).toMatchObject({ level: 1, deployablesVisible: false });
    for (const s of l1.sectors) expect(s.deployables).toBeNull();

    // StarNav 2: deployables resolve — kind + quantity only, owner hidden.
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, blind.playerId));
    await blind.caller.ship.installDrive({ drive: "starnav" }); // L2
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, blind.playerId));
    const l2 = await blind.caller.nav.scan({ radius: 1 });
    expect(l2.sensors).toMatchObject({ level: 2, deployablesVisible: true, hint: null });
    const sector4 = l2.sectors.find((s) => s.number === 4)!;
    expect(sector4.deployables).toEqual([
      { kind: "mines", quantity: 12 },
      { kind: "sentry_drones", quantity: 3 },
    ]);
    expect(JSON.stringify(sector4.deployables)).not.toContain("owner"); // ownership hidden by shape
    const origin = l2.sectors.find((s) => s.number === 5)!;
    expect(origin.distance).toBe(0);
    expect(origin.deployables).toEqual([]); // swept clean — and NO limpet leak anywhere
    expect(JSON.stringify(l2.sectors)).not.toContain("limpet");
  });

  it("fighters removal leaves mines fully functional through the scan + entry pipeline", async () => {
    const w = await limpetWorld();
    const miner = await enroll(w.id, 4, 1_000_000);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 50 });
    const victim = await enroll(w.id, 5, 100_000);
    await db.update(ships).set({ shields: 2_000 }).where(and(eq(ships.playerId, victim.playerId), eq(ships.active, true)));
    // Real router path: mines still bite on entry with fighters gone.
    const move = await victim.caller.nav.move({ fromSector: 5, toSector: 4 });
    expect(move.encounter).not.toBeNull();
    expect(move.encounter!.minesTriggered).toBeGreaterThan(0);
    expect(move.encounter!.mineDamage).toBeGreaterThan(0);
  });
});

describe("nav.warpPreview hazard markers", () => {
  it("marks hazards on KNOWN route sectors and carries no deployables intel", async () => {
    const w = await limpetWorld();
    await db.insert(hazards).values({ galaxyId: w.id, sectorNumber: 4, hazardType: "asteroid_field" });
    const a = await enroll(w.id, 5, 1_000_000);
    // Walk 5→4→5 to know both sectors, then preview a warp back to 4.
    await a.caller.nav.move({ fromSector: 5, toSector: 4 });
    await a.caller.nav.move({ fromSector: 4, toSector: 5 });
    const preview = await a.caller.nav.warpPreview({ toSector: 4 });
    expect(preview.hazards).toEqual([{ sectorNumber: 4, hazardTypes: ["asteroid_field"] }]);
    expect(JSON.stringify(preview)).not.toContain("deploy"); // no deployables intel in previews
  });
});
