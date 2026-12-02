/**
 * #370 mines bite (stack-scaled trigger cap + T1 survival floor) and #371
 * mine recovery + Patrol-line sweeping — over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  outboxEvents,
  players,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_ORDNANCE_CATALOG, type OrdnanceCatalog } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer } from "../repos/nav.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** 0 (fed_core) — 1 — 4 — 5, all but 0 deployable middle space away from the ring at 4/5. */
async function world() {
  const id = `mines-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db
    .insert(sectors)
    .values([0, 1, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: n === 0 ? ("fed_core" as const) : ("middle" as const) })));
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 4), ...both(4, 5)]);
  return id;
}

async function enroll(galaxyId: string, sector: number, mines = 100) {
  const uid = `mines-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Mn ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, sectorNumber: sector, inventory: { proximity_mine: mines } })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

const activeShip = async (playerId: string) =>
  (await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true))))[0]!;

const enter = (playerId: string, from: number, to: number, catalog: OrdnanceCatalog = DEFAULT_ORDNANCE_CATALOG) =>
  movePlayer(db, { playerId, fromSector: from, toSector: to, ordnance: { catalog, rng: () => 0 } });

const legacyCatalog = (): OrdnanceCatalog => {
  const { mineTriggerScaling: _a, mineSurvivalFloorMaxTier: _b, mineSweep: _c, ...rest } = DEFAULT_ORDNANCE_CATALOG;
  return rest;
};

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "mines-tests");
  await seedShipCatalog(db, "mines-tests");
  await seedOrdnanceCatalog(db, "mines-tests");
  await seedItemsCatalog(db, "mines-tests");
});

describe("#370 trigger cap scales with the stack", () => {
  it("a full 100-mine sector fires 10 on entry; the legacy flat row still fires 3", async () => {
    const g = await world();
    const miner = await enroll(g, 4);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 100 });
    const tank = await enroll(g, 5);
    await db.update(ships).set({ shields: 10_000 }).where(eq(ships.id, (await activeShip(tank.playerId)).id));

    const scaled = await enter(tank.playerId, 5, 4);
    expect(scaled.encounter!.minesTriggered).toBe(10);
    expect(scaled.encounter!.mineDamage).toBe(10 * 8 * 4); // rng 0 → the min roll
    await enter(tank.playerId, 4, 5);
    const legacy = await enter(tank.playerId, 5, 4, legacyCatalog());
    expect(legacy.encounter!.minesTriggered).toBe(3);
  });

  it("small fields keep the legacy floor of 3 triggers", async () => {
    const g = await world();
    const miner = await enroll(g, 4);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 12 });
    const tank = await enroll(g, 5);
    await db.update(ships).set({ shields: 10_000 }).where(eq(ships.id, (await activeShip(tank.playerId)).id));
    expect((await enter(tank.playerId, 5, 4)).encounter!.minesTriggered).toBe(3);
  });
});

describe("#370 new-player survival floor", () => {
  it("a fresh starter scout limps out of a full field at 1 hull — and dies on the next entry", async () => {
    const g = await world();
    const miner = await enroll(g, 4);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 100 });
    const rookie = await enroll(g, 5);
    expect((await activeShip(rookie.playerId)).classKey).toBe("starter_scout");

    const first = await enter(rookie.playerId, 5, 4);
    expect(first.encounter).toMatchObject({ shipDestroyed: false, survivalFloor: true });
    const after = await activeShip(rookie.playerId);
    expect(after.hull).toBe(1);
    expect(after.shields).toBe(0);
    const [receipt] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, rookie.playerId), eq(outboxEvents.eventType, "OrdnanceTriggered")));
    expect((receipt!.payload as Record<string, unknown>).survivalFloor).toBe(true);

    await enter(rookie.playerId, 4, 5);
    const second = await enter(rookie.playerId, 5, 4);
    expect(second.encounter).toMatchObject({ shipDestroyed: true, survivalFloor: false });
  });

  it("a T2 hull gets no floor", async () => {
    const g = await world();
    const miner = await enroll(g, 4);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 100 });
    const victim = await enroll(g, 5);
    await db
      .update(ships)
      .set({ classKey: "border_sentry", shields: 50, hull: 100 })
      .where(eq(ships.id, (await activeShip(victim.playerId)).id));
    const hit = await enter(victim.playerId, 5, 4);
    expect(hit.encounter).toMatchObject({ shipDestroyed: true, survivalFloor: false });
  });
});

describe("#371 ordnance.recoverMines", () => {
  it("returns own mines to inventory for a turn, partial or whole, and drops cloak + landing", async () => {
    const g = await world();
    const a = await enroll(g, 4, 30);
    await a.caller.ordnance.deploy({ kind: "mines", quantity: 30 });
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, a.playerId));

    const readout = await a.caller.ordnance.mineActions();
    expect(readout).toMatchObject({ ownMines: 30, canRecover: true, recoverTurnCost: 1, hostileMines: 0 });

    const turnsBefore = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.turns;
    const part = await a.caller.ordnance.recoverMines({ quantity: 10 });
    expect(part).toMatchObject({ recovered: 10, aboard: 10, leftInField: 20 });
    expect(part.player.turns).toBe(turnsBefore - 1);
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(row!.cloakedUntil).toBeNull();

    const rest = await a.caller.ordnance.recoverMines();
    expect(rest).toMatchObject({ recovered: 20, aboard: 30, leftInField: 0 });
    const left = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, a.playerId));
    expect(left).toHaveLength(0);
    await expect(a.caller.ordnance.recoverMines()).rejects.toMatchObject({ message: expect.stringContaining("no mines") });
  });

  it("never touches another captain's field", async () => {
    const g = await world();
    const owner = await enroll(g, 4);
    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 20 });
    const other = await enroll(g, 4);
    await expect(other.caller.ordnance.recoverMines()).rejects.toMatchObject({ message: expect.stringContaining("no mines") });
    const [field] = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, owner.playerId));
    expect(field!.quantity).toBe(20);
  });
});

describe("#371 ordnance.sweepMines", () => {
  it("only Patrol-line T3+ hulls may sweep", async () => {
    const g = await world();
    const owner = await enroll(g, 4);
    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 20 });
    const rookie = await enroll(g, 4);
    const readout = await rookie.caller.ordnance.mineActions();
    expect(readout).toMatchObject({ hostileMines: 20, isSweeper: false, canSweep: false });
    await expect(rookie.caller.ordnance.sweepMines()).rejects.toMatchObject({ message: expect.stringContaining("Patrol-line") });
    // Enforcer line T4 is Federation but not patrol.
    await db.update(ships).set({ classKey: "star_marshal", torps: 50 }).where(eq(ships.id, (await activeShip(rookie.playerId)).id));
    await expect(rookie.caller.ordnance.sweepMines()).rejects.toMatchObject({ message: expect.stringContaining("Patrol-line") });
  });

  it("clears one mine per torpedo, tells the owner, and drops the sweeper's cloak", async () => {
    const g = await world();
    const owner = await enroll(g, 4);
    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 20 });
    const warden = await enroll(g, 4);
    await db.update(ships).set({ classKey: "sector_warden", torps: 15 }).where(eq(ships.id, (await activeShip(warden.playerId)).id));
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, warden.playerId));

    const readout = await warden.caller.ordnance.mineActions();
    expect(readout).toMatchObject({ isSweeper: true, canSweep: true, sweepable: 15, torpsPerMine: 1, sweepBlockedReason: null });

    const res = await warden.caller.ordnance.sweepMines();
    expect(res).toMatchObject({ swept: 15, torpsSpent: 15, minesRemaining: 5 });
    expect((await activeShip(warden.playerId)).torps).toBe(0);
    const [field] = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, owner.playerId));
    expect(field!.quantity).toBe(5);
    const [me] = await db.select().from(players).where(eq(players.id, warden.playerId));
    expect(me!.cloakedUntil).toBeNull();
    const [notice] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, owner.playerId), eq(outboxEvents.eventType, "OrdnanceDestroyed")));
    expect(notice!.payload).toMatchObject({ units: 15, kind: "mines", swept: true, attackerPlayerId: warden.playerId });

    // Out of torpedoes: blocked with the reason.
    const empty = await warden.caller.ordnance.mineActions();
    expect(empty).toMatchObject({ canSweep: false, sweepable: 0 });
    await expect(warden.caller.ordnance.sweepMines()).rejects.toMatchObject({ message: expect.stringContaining("torpedo") });
  });

  it("does not sweep your own field", async () => {
    const g = await world();
    const warden = await enroll(g, 4);
    await warden.caller.ordnance.deploy({ kind: "mines", quantity: 20 });
    await db.update(ships).set({ classKey: "sector_warden", torps: 50 }).where(eq(ships.id, (await activeShip(warden.playerId)).id));
    await expect(warden.caller.ordnance.sweepMines()).rejects.toMatchObject({ message: expect.stringContaining("No hostile mines") });
  });
});
