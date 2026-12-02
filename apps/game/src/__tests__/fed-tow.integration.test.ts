/**
 * #601 — Federation tow on turn renewal (Lucifer). Paragons at alignment ≥
 * 1000 sitting in Fed territory are relocated when a cycle boundary
 * materializes. SAFE_TERRITORY is unchanged.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  outboxEvents,
  players,
  seasons,
  sectorLinks,
  sectors,
  ships,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { resetTurnsIfDue, type PlayerRow } from "../repos/players.js";
import { spendTurns } from "../repos/turns.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

const PREV_CYCLE = new Date("2030-03-14T11:00:00.000Z");
const IN_CYCLE = new Date("2030-03-14T12:30:00.000Z");

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Tiny galaxy: 0 fed_core ↔ 1 middle (non-Fed); 2 fed_space dead-end off 0. */
async function fedTowWorld() {
  const id = `ft-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const, territory: "federation" as const, safeZone: true },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 2, gridX: 0, gridY: 1, region: "fed_space" as const, territory: "federation" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
    { galaxyId: id, fromSector: 0, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 0 },
  ]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `ft-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ft ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

async function setTank(playerId: string, turns: number, lastTurnReset: Date): Promise<PlayerRow> {
  await db.update(players).set({ turns, lastTurnReset }).where(eq(players.id, playerId));
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return row!;
}

async function rowOf(playerId: string): Promise<PlayerRow> {
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return row!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ft-tests");
  await seedShipCatalog(db, "ft-tests");
  await seedProgressionConfig(db, "ft-tests");
});

describe("#601 Fed tow on turn renewal", () => {
  it("resetTurnsIfDue tows alignment 1000 out of Fed to adjacent non-Fed", async () => {
    const { id } = await fedTowWorld();
    const { playerId } = await enroll(id);
    await db.update(players).set({ alignment: 1000, sectorNumber: 0 }).where(eq(players.id, playerId));
    const before = await setTank(playerId, 10, PREV_CYCLE);

    const after = await resetTurnsIfDue(db, before, IN_CYCLE);
    expect(after.sectorNumber).toBe(1);
    expect(after.turns).toBeGreaterThan(10);

    const [evt] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, playerId), eq(outboxEvents.eventType, "TowedFromFederation")))
      .limit(1);
    expect(evt).toBeTruthy();
    expect(evt!.payload).toMatchObject({ fromSector: 0, toSector: 1, alignment: 1000 });
  });

  it("alignment 999 stays in Fed on renewal", async () => {
    const { id } = await fedTowWorld();
    const { playerId } = await enroll(id);
    await db.update(players).set({ alignment: 999, sectorNumber: 0 }).where(eq(players.id, playerId));
    const before = await setTank(playerId, 10, PREV_CYCLE);

    const after = await resetTurnsIfDue(db, before, IN_CYCLE);
    expect(after.sectorNumber).toBe(0);
    const events = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, playerId), eq(outboxEvents.eventType, "TowedFromFederation")));
    expect(events).toHaveLength(0);
  });

  it("alignment 1000 already outside Fed is a no-op", async () => {
    const { id } = await fedTowWorld();
    const { playerId } = await enroll(id);
    await db.update(players).set({ alignment: 1000, sectorNumber: 1 }).where(eq(players.id, playerId));
    const before = await setTank(playerId, 10, PREV_CYCLE);

    const after = await resetTurnsIfDue(db, before, IN_CYCLE);
    expect(after.sectorNumber).toBe(1);
  });

  it("spendTurns regenerating also tows (no prior resetTurnsIfDue)", async () => {
    const { id } = await fedTowWorld();
    const { playerId } = await enroll(id);
    await db.update(players).set({ alignment: 1000, sectorNumber: 0, turns: 50, lastTurnReset: PREV_CYCLE }).where(eq(players.id, playerId));
    const player = await rowOf(playerId);

    await db.transaction(async (tx) => {
      const turnFields = await spendTurns(tx, player, 1, IN_CYCLE);
      await tx.update(players).set(turnFields).where(eq(players.id, playerId));
    });

    const after = await rowOf(playerId);
    expect(after.sectorNumber).toBe(1);
    expect(after.turns).toBeGreaterThan(0);
  });

  it("clears a landed flag when towing", async () => {
    const { id } = await fedTowWorld();
    const { playerId } = await enroll(id);
    await db.update(players).set({ alignment: 1000, sectorNumber: 0 }).where(eq(players.id, playerId));
    // Any non-null landed marker — tow must clear it (planet row not required for the flag).
    await db.update(ships).set({ landedOnPlanet: randomUUID() }).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
    const before = await setTank(playerId, 10, PREV_CYCLE);

    await resetTurnsIfDue(db, before, IN_CYCLE);
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
    expect(ship!.landedOnPlanet).toBeNull();
    expect((await rowOf(playerId)).sectorNumber).toBe(1);
  });
});
