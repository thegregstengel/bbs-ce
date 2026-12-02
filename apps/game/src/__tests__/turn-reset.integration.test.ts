/**
 * TURN RESETS — the refill contract, pinned end to end (design A7: a FULL
 * reset at the configured cycle boundary, no carryover, capped at the
 * player's own `maxTurns`).
 *
 * Regeneration is LAZY: nothing on the 4h world tick refills anybody. The
 * tank refills when the player's next request touches one of the two paths
 * that own the boundary math:
 *   - `resetTurnsIfDue` (repos/players.ts) — the read-side refill, called at
 *     the top of `player.me` and `nav.sector`;
 *   - `spendTurns` (repos/turns.ts) — the write-side refill, folded into the
 *     same UPDATE as every turn spend, inside the caller's row lock.
 * Both call ONE domain function (`calculateTurnState`), so there is exactly
 * one definition of "is a refill due".
 *
 * Every assertion here injects the clock. Nothing sleeps.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
  streaks,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_STREAKS_CONFIG,
  initialPortStock,
  refillsBetween,
  utcDay,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { resetTurnsIfDue, type PlayerRow } from "../repos/players.js";
import { spendTurns } from "../repos/turns.js";
import { buyProvisions, PortServiceError } from "../repos/portServices.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

/** Default season: 4h cycles, boundaries at 00/04/08/12/16/20 UTC. */
const PREV_CYCLE = new Date("2030-03-14T11:00:00.000Z"); // inside the 08:00 block
const IN_CYCLE = new Date("2030-03-14T12:30:00.000Z"); // inside the 12:00 block
const JUST_BEFORE = new Date("2030-03-14T15:59:59.999Z"); // last instant of the 12:00 block
const AT_BOUNDARY = new Date("2030-03-14T16:00:00.000Z"); // first instant of the 16:00 block

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function turnWorld() {
  const id = `tr-test-${randomUUID().slice(0, 8)}`;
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
  // Agri = the `supplies` service (the turn faucet) — sector 0, where captains spawn.
  const agri = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "agri")!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId: id, sectorNumber: 0, name: "Turn Farm", archetype: "agri" })
    .returning();
  await db.insert(portStock).values(initialPortStock(agri, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `tr-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Tr ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Put the tank in a known state and hand back the row the code would read. */
async function setTank(playerId: string, turns: number, lastTurnReset: Date): Promise<PlayerRow> {
  await db.update(players).set({ turns, lastTurnReset }).where(eq(players.id, playerId));
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return row!;
}

async function rowOf(playerId: string): Promise<PlayerRow> {
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return row!;
}

/** The supplies archetypes the router computes before calling the repo. */
const SUPPLIES = DEFAULT_MARKET_CATALOG.archetypes.filter((a) => a.services.includes("supplies")).map((a) => a.key);

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "tr-tests");
  await seedShipCatalog(db, "tr-tests");
  await seedProgressionConfig(db, "tr-tests");
});

describe("the refill itself", () => {
  it("crossing ONE boundary refills to the cap exactly — and not a turn beyond", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const stale = await setTank(a.playerId, 7, PREV_CYCLE);

    const refilled = await resetTurnsIfDue(db, stale, IN_CYCLE);
    expect(refilled.turns).toBe(stale.maxTurns);
    expect(refilled.lastTurnReset.getTime()).toBe(IN_CYCLE.getTime());
    // Persisted, not just returned.
    expect((await rowOf(a.playerId)).turns).toBe(stale.maxTurns);

    // Idempotent inside the same cycle: a second call is a no-op, not a top-up.
    const again = await resetTurnsIfDue(db, refilled, new Date("2030-03-14T15:00:00.000Z"));
    expect(again.turns).toBe(stale.maxTurns);
    expect(again.lastTurnReset.getTime()).toBe(IN_CYCLE.getTime());
  });

  it("does NOT fire early — the last millisecond of a cycle is still that cycle", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const stale = await setTank(a.playerId, 11, IN_CYCLE);

    const untouched = await resetTurnsIfDue(db, stale, JUST_BEFORE);
    expect(untouched.turns).toBe(11);
    expect(untouched.lastTurnReset.getTime()).toBe(IN_CYCLE.getTime());
    expect((await rowOf(a.playerId)).turns).toBe(11);

    // …and fires on the very first millisecond of the next one.
    const fresh = await resetTurnsIfDue(db, untouched, AT_BOUNDARY);
    expect(fresh.turns).toBe(stale.maxTurns);
    expect(fresh.lastTurnReset.getTime()).toBe(AT_BOUNDARY.getTime());
  });

  it("N cycles away = ONE refill, capped — never N × maxTurns", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    // 30 days at 4h cycles = 180 crossed boundaries.
    const longGone = new Date("2030-02-12T12:30:00.000Z");
    const stale = await setTank(a.playerId, 0, longGone);
    expect(refillsBetween(longGone, IN_CYCLE)).toBe(180);

    const refilled = await resetTurnsIfDue(db, stale, IN_CYCLE);
    expect(refilled.turns).toBe(stale.maxTurns);
    // The DB CHECK (`turns_bounds`) is the backstop: turns <= max_turns, always.
    expect(refilled.turns).toBeLessThanOrEqual(refilled.maxTurns);
  });

  it("the tank fills to the player's OWN maxTurns, not any shipped constant", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    // A shorter tank than the 250 default. (turns and max_turns move together:
    // the `turns_bounds` CHECK refuses an intermediate over-cap row.)
    await db.update(players).set({ maxTurns: 90, turns: 4, lastTurnReset: PREV_CYCLE }).where(eq(players.id, a.playerId));
    const stale = await rowOf(a.playerId);
    expect(stale.maxTurns).toBe(90);

    const refilled = await resetTurnsIfDue(db, stale, IN_CYCLE);
    expect(refilled.turns).toBe(90);
  });
});

describe("spending across a boundary", () => {
  it("refills FIRST and then charges — it does not credit back what was spent", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const stale = await setTank(a.playerId, 3, PREV_CYCLE);

    // 3 turns in the tank, a 5-turn ask: this must succeed off the fresh tank
    // rather than raise InsufficientTurns.
    const fields = await spendTurns(db, stale, 5, IN_CYCLE);
    expect(fields.turns).toBe(stale.maxTurns - 5);
    expect(fields.lastTurnReset.getTime()).toBe(IN_CYCLE.getTime());
  });

  it("a spend inside the cycle is a plain debit; the next boundary restores the FULL tank", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const a0 = await setTank(a.playerId, 100, IN_CYCLE);

    // Real write path: nav.move spends through spendTurns under the row lock.
    const moved = await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(moved.player.turns).toBe(99);
    const spent = await rowOf(a.playerId);
    expect(spent.lastTurnReset.getTime()).toBe(a0.lastTurnReset.getTime()); // untouched by the spend

    // Boundary crosses → full tank, not "99 + what you spent".
    const refilled = await resetTurnsIfDue(db, spent, AT_BOUNDARY);
    expect(refilled.turns).toBe(spent.maxTurns);
  });

  it("an empty tank refuses the spend and reports the REAL next boundary", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const empty = await setTank(a.playerId, 0, IN_CYCLE);

    await expect(spendTurns(db, empty, 1, new Date("2030-03-14T15:30:00.000Z"))).rejects.toThrow(/Resets in 30 minutes/);
    expect((await rowOf(a.playerId)).turns).toBe(0); // a refusal writes nothing
  });
});

describe("the boundary race", () => {
  /**
   * Two requests can arrive at the same instant holding the SAME stale row.
   * `resetTurnsIfDue` guards its UPDATE on the row's own `last_turn_reset`,
   * so exactly one wins and the losers re-read. A double refill would be
   * invisible by value (both write maxTurns), so this asserts the winner by
   * timestamp: each caller stamps a distinct `now`.
   */
  it("concurrent refills at the boundary: exactly one write lands, the rest re-read it", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const stale = await setTank(a.playerId, 2, PREV_CYCLE);

    const clocks = Array.from({ length: 8 }, (_, i) => new Date(AT_BOUNDARY.getTime() + i));
    const results = await Promise.all(clocks.map((now) => resetTurnsIfDue(db, stale, now)));

    const persisted = await rowOf(a.playerId);
    expect(persisted.turns).toBe(stale.maxTurns);
    // Every caller reports the SAME reset instant — the one that actually won.
    const stamps = new Set(results.map((r) => r.lastTurnReset.getTime()));
    expect(stamps.size).toBe(1);
    expect([...stamps][0]).toBe(persisted.lastTurnReset.getTime());
    expect(clocks.map((c) => c.getTime())).toContain(persisted.lastTurnReset.getTime());
  });

  /**
   * The dangerous interleaving: a stale read-side refill landing AFTER a
   * spend already refilled-and-charged. If the guard were dropped, the reset
   * would hand the spent turns back. Spends are driven the way every repo
   * drives them — lock the row, then `spendTurns` inside the same tx.
   */
  it("a stale refill cannot clobber concurrent spends", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const stale = await setTank(a.playerId, 2, PREV_CYCLE);

    const spendOnce = () =>
      db.transaction(async (tx) => {
        const [locked] = await tx.select().from(players).where(eq(players.id, a.playerId)).for("update");
        const fields = await spendTurns(tx, locked!, 1, AT_BOUNDARY);
        await tx.update(players).set(fields).where(eq(players.id, a.playerId));
      });

    await Promise.all([
      ...Array.from({ length: 5 }, spendOnce),
      ...Array.from({ length: 5 }, () => resetTurnsIfDue(db, stale, AT_BOUNDARY)),
    ]);

    // Fresh tank, five turns gone. Anything above this is a refill that ate a spend.
    expect((await rowOf(a.playerId)).turns).toBe(stale.maxTurns - 5);
  });
});

describe("turn GRANTS respect the pending refill", () => {
  /**
   * Provisions are bought with credits. A captain sitting on a stale tank at
   * the top of a new cycle is already owed a full refill — charging them for
   * turns the very next request hands over free is a straight credit theft
   * (the grant is written without touching `last_turn_reset`, so the refill
   * still fires and wipes it).
   */
  it("buyProvisions applies the due refill before it prices anything", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const stale = await setTank(a.playerId, 2, PREV_CYCLE);
    const creditsBefore = stale.credits;

    // Tank is owed a refill → after it, the tank is FULL → nothing to sell.
    await expect(
      buyProvisions(db, { playerId: a.playerId, turns: 5, suppliesArchetypes: SUPPLIES, now: IN_CYCLE })
    ).rejects.toBeInstanceOf(PortServiceError);

    // Not one credit charged, and no phantom turns banked onto the stale row.
    const after = await rowOf(a.playerId);
    expect(after.credits).toBe(creditsBefore);
    expect(after.turns).toBe(2);
    // The refill the sale was priced against is the one the next request lands.
    expect((await resetTurnsIfDue(db, after, IN_CYCLE)).turns).toBe(stale.maxTurns);
  });

  it("provisions still top up a partial tank inside the cycle", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const player = await setTank(a.playerId, 200, IN_CYCLE);

    const bought = await buyProvisions(db, { playerId: a.playerId, turns: 3, suppliesArchetypes: SUPPLIES, maxCost: 3_800, now: IN_CYCLE });
    expect(bought.turnsGranted).toBe(3);
    expect(bought.player.turns).toBe(203);
    expect(bought.player.credits).toBe(player.credits - (800 + 1_200 + 1_800)); // #369 escalation
    // A top-up is not a refill: the boundary clock is untouched.
    expect(bought.player.lastTurnReset.getTime()).toBe(IN_CYCLE.getTime());
  });

  /**
   * Reward turn grants (streak milestones, event claims, consumables) cap at
   * the player's OWN tank. A hardcoded 250 both over-fills a shorter season
   * tank (straight into the `turns_bounds` CHECK) and silently swallows the
   * grant on a longer one.
   */
  it("a streak milestone grant caps at the player's maxTurns, not a hardcoded 250", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ maxTurns: 100, turns: 98 }).where(eq(players.id, a.playerId));
    await db
      .insert(streaks)
      .values({ userId: a.uid, current: 7, longest: 7, lastActionDay: utcDay(new Date()) })
      .onConflictDoUpdate({
        target: streaks.userId,
        set: { current: 7, longest: 7, lastActionDay: utcDay(new Date()) },
      });

    const milestone = DEFAULT_STREAKS_CONFIG.milestones.find((m) => m.day === 7)!;
    expect(milestone.turns).toBe(5); // 98 + 5 would breach a 100-turn tank

    const claim = await a.caller.streaks.claim({ day: 7 });
    expect(claim.player.turns).toBe(100);
    expect((await rowOf(a.playerId)).turns).toBe(100);
  });
});
