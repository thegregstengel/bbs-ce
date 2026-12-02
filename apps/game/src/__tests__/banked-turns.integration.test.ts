/**
 * BANKED TURNS (#337) — end to end against a real DB, clock injected.
 *
 * The regime is per-galaxy CONFIG: a `turn_costs` write with
 * `regenMode: "accrue"` is the switch, and setGameConfig migrates every live
 * captain in the same transaction (switch-day rule: cap := 1,000, tank :=
 * max(owed, 500), clock restarts). After that the lazy regen paths
 * (resetTurnsIfDue / spendTurns / buyProvisions / player echoes) add 500 per
 * 12h UTC boundary, capped at the bank.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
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
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_TURN_COSTS_CONFIG, initialPortStock, provisionQuote, type TurnCostsConfig } from "@bbs/domain";
import { setGameConfig } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { resetTurnsIfDue, type PlayerRow } from "../repos/players.js";
import { spendTurns } from "../repos/turns.js";
import { buyProvisions, PortServiceError } from "../repos/portServices.js";
import { destroyShipAndEjectPod } from "../repos/destruction.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

const BANKED: TurnCostsConfig = {
  ...DEFAULT_TURN_COSTS_CONFIG,
  regenMode: "accrue",
  cycleLengthHours: 12,
  maxTurns: 1000,
  turnsPerCycle: 500,
};

/** 12h grid: boundaries at 00:00 / 12:00 UTC. */
const SWITCH = new Date("2030-03-14T13:00:00.000Z"); // inside the 12:00 block
const SAME_CYCLE = new Date("2030-03-14T23:59:59.000Z");
const ONE_LATER = new Date("2030-03-15T01:00:00.000Z"); // 1 boundary (03-15 00:00)
const THREE_LATER = new Date("2030-03-16T01:00:00.000Z"); // 3 boundaries

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `bt-test-${randomUUID().slice(0, 8)}`;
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
  const agri = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "agri")!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId: id, sectorNumber: 0, name: "Turn Farm", archetype: "agri" })
    .returning();
  await db.insert(portStock).values(initialPortStock(agri, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `bt-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Bt ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function rowOf(playerId: string): Promise<PlayerRow> {
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return row!;
}

async function setTank(playerId: string, turns: number, lastTurnReset: Date): Promise<PlayerRow> {
  await db.update(players).set({ turns, lastTurnReset }).where(eq(players.id, playerId));
  return rowOf(playerId);
}

function switchToBanked(galaxyId: string, now = SWITCH, value: TurnCostsConfig = BANKED) {
  return setGameConfig(db, { scope: `galaxy:${galaxyId}`, key: "turn_costs", value, updatedBy: "bt-tests", now });
}

/** A galaxy already on banked turns, with one captain at a known tank. */
async function bankedCaptain(turns: number, lastTurnReset: Date) {
  const w = await world();
  await switchToBanked(w.id);
  const a = await enroll(w.id);
  return { w, a, row: await setTank(a.playerId, turns, lastTurnReset) };
}

const SUPPLIES = DEFAULT_MARKET_CATALOG.archetypes.filter((a) => a.services.includes("supplies")).map((a) => a.key);

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "bt-tests");
  await seedShipCatalog(db, "bt-tests");
  await seedProgressionConfig(db, "bt-tests");
});

describe("the switch is a config write (switch-day rule)", () => {
  it("moves every live captain to cap 1,000 and tank max(owed, 500); departed captains untouched", async () => {
    const w = await world();
    const low = await enroll(w.id);
    const stale = await enroll(w.id);
    const gone = await enroll(w.id);
    // Same 4h cycle as the switch, 30 left.
    await setTank(low.playerId, 30, new Date("2030-03-14T12:10:00.000Z"));
    // Idle for days — owed a 4h refill (250) under the OLD regime.
    await setTank(stale.playerId, 0, new Date("2030-03-10T00:00:00.000Z"));
    await db.update(players).set({ turns: 17, leftAt: new Date("2030-03-01T00:00:00.000Z") }).where(eq(players.id, gone.playerId));

    const result = await switchToBanked(w.id);
    expect(result.turnRegimeSwitch).toEqual({ galaxies: 1, players: 2 });

    for (const id of [low.playerId, stale.playerId]) {
      const r = await rowOf(id);
      expect(r.maxTurns).toBe(1000);
      expect(r.turns).toBe(500);
      expect(r.lastTurnReset.getTime()).toBe(SWITCH.getTime());
    }
    const left = await rowOf(gone.playerId);
    expect(left.maxTurns).toBe(250);
    expect(left.turns).toBe(17);

    // The first banked grant lands at the next 12h boundary — not before.
    expect((await resetTurnsIfDue(db, await rowOf(low.playerId), SAME_CYCLE)).turns).toBe(500);
    expect((await resetTurnsIfDue(db, await rowOf(low.playerId), ONE_LATER)).turns).toBe(1000);
  });

  it("re-pasting the same banked config (or a cost-only edit) touches nobody", async () => {
    const { w, a } = await bankedCaptain(640, SWITCH);
    const again = await switchToBanked(w.id, new Date("2030-03-14T14:00:00.000Z"));
    expect(again.turnRegimeSwitch).toEqual({ galaxies: 0, players: 0 });
    const costOnly = await switchToBanked(w.id, new Date("2030-03-14T14:00:00.000Z"), {
      ...BANKED,
      costs: { ...BANKED.costs, move: 2 },
    });
    expect(costOnly.turnRegimeSwitch).toEqual({ galaxies: 0, players: 0 });
    const r = await rowOf(a.playerId);
    expect(r.turns).toBe(640);
    expect(r.lastTurnReset.getTime()).toBe(SWITCH.getTime());
  });

  it("a deploy changes nothing: an untouched galaxy stays on the 250 full reset", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const r = await rowOf(a.playerId);
    expect(r.maxTurns).toBe(250);
    const stale = await setTank(a.playerId, 3, new Date("2030-03-14T07:00:00.000Z"));
    expect((await resetTurnsIfDue(db, stale, SWITCH)).turns).toBe(250);
  });

  it("rollback (accrue → reset) clamps every tank to the reset cap", async () => {
    const { w, a } = await bankedCaptain(900, SWITCH);
    const back = await switchToBanked(w.id, new Date("2030-03-14T14:00:00.000Z"), DEFAULT_TURN_COSTS_CONFIG);
    expect(back.turnRegimeSwitch?.players).toBe(1);
    const r = await rowOf(a.playerId);
    expect(r.maxTurns).toBe(250);
    expect(r.turns).toBe(250);
  });

  it("captains who join after the switch start on one grant under the bank cap", async () => {
    const w = await world();
    await switchToBanked(w.id);
    const a = await enroll(w.id);
    const r = await rowOf(a.playerId);
    expect(r.maxTurns).toBe(1000);
    expect(r.turns).toBe(500);
  });
});

describe("accrual", () => {
  it("0 / 1 / 3 elapsed boundaries add 0 / 500 / capped grants", async () => {
    const { a, row } = await bankedCaptain(140, SWITCH);
    expect((await resetTurnsIfDue(db, row, SAME_CYCLE)).turns).toBe(140);

    const one = await resetTurnsIfDue(db, row, ONE_LATER);
    expect(one.turns).toBe(640);
    expect(one.lastTurnReset.getTime()).toBe(ONE_LATER.getTime());
    // Idempotent re-read in the same cycle.
    expect((await resetTurnsIfDue(db, one, new Date("2030-03-15T11:59:00.000Z"))).turns).toBe(640);

    const three = await resetTurnsIfDue(db, await setTank(a.playerId, 140, SWITCH), THREE_LATER);
    expect(three.turns).toBe(1000);
  });

  it("a captain who skips a cycle from empty has the full 1,000 at the next login", async () => {
    const { row } = await bankedCaptain(0, SWITCH);
    expect((await resetTurnsIfDue(db, row, new Date("2030-03-15T12:30:00.000Z"))).turns).toBe(1000);
  });

  it("spendTurns banks the due grants first, then charges", async () => {
    const { row } = await bankedCaptain(100, SWITCH);
    const fields = await spendTurns(db, row, 5, ONE_LATER);
    expect(fields.turns).toBe(595);
    expect(fields.lastTurnReset.getTime()).toBe(ONE_LATER.getTime());
  });

  it("concurrent regen at the boundary: one write lands, nobody ends above the cap", async () => {
    const { a, row } = await bankedCaptain(900, SWITCH);
    const results = await Promise.all([0, 1, 2, 3].map(() => resetTurnsIfDue(db, row, ONE_LATER)));
    for (const r of results) expect(r.turns).toBe(1000);
    const final = await rowOf(a.playerId);
    expect(final.turns).toBe(1000);
    expect(final.turns).toBeLessThanOrEqual(final.maxTurns);
  });

  it("player.me carries the bank shape: mode, per-cycle grant, next grant, 12h boundary", async () => {
    const { a } = await bankedCaptain(640, new Date());
    const me = await a.caller.player.me();
    const p = me.enrollment!.player;
    expect(p.turnRegenMode).toBe("accrue");
    expect(p.maxTurns).toBe(1000);
    expect(p.turnsPerCycle).toBe(500);
    expect(p.nextTurnGrant).toBe(360);
    const next = new Date(p.nextTurnReset);
    expect(next.getUTCMinutes()).toBe(0);
    expect([0, 12]).toContain(next.getUTCHours());
  });
});

describe("death empties the bank", () => {
  it("a destroyed captain drops to 0 — pending grants included — and refills from the next boundary", async () => {
    // Banked 800 and idle since before a boundary: 1,000 was owed.
    const { a } = await bankedCaptain(800, SWITCH);
    const diedAt = new Date("2030-03-15T03:00:00.000Z");
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.transaction(async (tx) => {
      const [player] = await tx.select().from(players).where(eq(players.id, a.playerId)).for("update");
      await destroyShipAndEjectPod(tx, { player: player!, shipId: ship!.id, cause: "test", now: diedAt });
    });
    const dead = await rowOf(a.playerId);
    expect(dead.turns).toBe(0);
    expect(dead.lastTurnReset.getTime()).toBe(diedAt.getTime());
    // Nothing comes back inside the same cycle…
    expect((await resetTurnsIfDue(db, dead, new Date("2030-03-15T11:00:00.000Z"))).turns).toBe(0);
    // …and the next boundary pays one grant, not the whole lost bank.
    expect((await resetTurnsIfDue(db, dead, new Date("2030-03-15T12:30:00.000Z"))).turns).toBe(500);
  });
});

describe("provisions under a 1,000 bank and 12h cycles", () => {
  it("a full bank refuses the sale; near the cap it charges only what fits", async () => {
    const { a } = await bankedCaptain(1000, SWITCH);
    await expect(
      buyProvisions(db, { playerId: a.playerId, turns: 5, suppliesArchetypes: SUPPLIES, now: SWITCH })
    ).rejects.toBeInstanceOf(PortServiceError);

    const before = await setTank(a.playerId, 998, SWITCH);
    const bought = await buyProvisions(db, { playerId: a.playerId, turns: 5, suppliesArchetypes: SUPPLIES, now: SWITCH });
    expect(bought.turnsGranted).toBe(2);
    expect(bought.player.turns).toBe(1000);
    // #369: rungs 1 and 2 of the escalation (800 + 1,200).
    expect(bought.player.credits).toBe(before.credits - provisionQuote(BANKED, 0, 2));
  });

  it("the ration is 20 per 12h cycle, escalating; a due grant is banked before pricing and the price resets", async () => {
    const { a } = await bankedCaptain(400, SWITCH);
    await db.update(players).set({ credits: 100_000_000 }).where(eq(players.id, a.playerId));
    const maxCost = 100_000_000;
    const first = await buyProvisions(db, { playerId: a.playerId, turns: 20, suppliesArchetypes: SUPPLIES, maxCost, now: SWITCH });
    expect(first.player.turns).toBe(420);
    expect(first.cost).toBe(provisionQuote(BANKED, 0, 20));
    await expect(
      buyProvisions(db, { playerId: a.playerId, turns: 1, suppliesArchetypes: SUPPLIES, maxCost, now: new Date("2030-03-14T20:00:00.000Z") })
    ).rejects.toMatchObject({ code: "CYCLE_LIMIT" });
    // Next 12h cycle: the +500 lands first (420 → 920), then the ration AND the price reset.
    const next = await buyProvisions(db, { playerId: a.playerId, turns: 5, suppliesArchetypes: SUPPLIES, maxCost, now: ONE_LATER });
    expect(next.player.turns).toBe(925);
    expect(next.cost).toBe(provisionQuote(BANKED, 0, 5));
  });
});
