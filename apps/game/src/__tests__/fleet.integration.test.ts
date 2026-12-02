/**
 * Fleet combat — conflict spec §2 (final leg) over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { corps, createDb, galaxies, players, seasons, sectors, seedBountyConfig, seedMarketConfig, seedShipCatalog, ships, type Db } from "@bbs/db";
import { COMBAT_CONFIG, DEFAULT_BOUNTY_CONFIG, DEFAULT_SHIP_CATALOG } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { fleetStrike } from "../repos/fleet.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function fleetWorld() {
  const id = `flt-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const });
  return id;
}

async function enroll(galaxyId: string, credits = 100_000) {
  const uid = `flt-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Flt ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function arm(playerId: string, stats: { fighters: number; shields: number; torps: number }) {
  await db.update(ships).set(stats).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "flt-tests");
  await seedShipCatalog(db, "flt-tests");
  await seedBountyConfig(db, "flt-tests");
});

describe("fleet formation", () => {
  it("corp-only, cap 3, one fleet per player, leader-leave disbands", async () => {
    const g = await fleetWorld();
    const solo = await enroll(g);
    await expect(solo.caller.fleet.form()).rejects.toMatchObject({ message: expect.stringContaining("corp") });

    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: `Strike ${randomUUID().slice(0, 4)}` });
    const { fleetId } = await leader.caller.fleet.form();

    const members = [] as Awaited<ReturnType<typeof enroll>>[];
    for (let i = 0; i < 3; i++) {
      const m = await enroll(g);
      await m.caller.corps.join({ corpId: corp.id });
      members.push(m);
    }
    // v2.0.6 discovery: corpmates see the open fleet; corpless players see nothing;
    // the leader never sees their own fleet as joinable.
    expect((await members[0]!.caller.fleet.joinable()).map((f) => f.fleetId)).toContain(fleetId);
    expect(await solo.caller.fleet.joinable()).toEqual([]);
    expect((await leader.caller.fleet.joinable()).map((f) => f.fleetId)).not.toContain(fleetId);

    await members[0]!.caller.fleet.join({ fleetId });
    await members[1]!.caller.fleet.join({ fleetId });
    await expect(members[2]!.caller.fleet.join({ fleetId })).rejects.toMatchObject({
      message: expect.stringContaining("cap"),
    });
    // Full fleets drop off the joinable list.
    expect((await members[2]!.caller.fleet.joinable()).map((f) => f.fleetId)).not.toContain(fleetId);
    await expect(members[0]!.caller.fleet.form()).rejects.toMatchObject({ code: "CONFLICT" });

    const view = await leader.caller.fleet.my();
    expect(view?.members).toHaveLength(3);

    const gone = await leader.caller.fleet.leave();
    expect(gone.disbanded).toBe(true);
    expect(await members[0]!.caller.fleet.my()).toBeNull(); // cascade
  });
});

describe("fleet.strike", () => {
  it("a combined strike loots the target into the CORP BANK, distributes attrition, and only the leader fires", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: `Wolves ${randomUUID().slice(0, 4)}` });
    const wing = await enroll(g);
    await wing.caller.corps.join({ corpId: corp.id });
    const { fleetId } = await leader.caller.fleet.form();
    await wing.caller.fleet.join({ fleetId });
    await arm(leader.playerId, { fighters: 2000, shields: 2000, torps: 200 });
    await arm(wing.playerId, { fighters: 1000, shields: 1000, torps: 100 });

    const prey = await enroll(g, 50_000);
    await arm(prey.playerId, { fighters: 10, shields: 10, torps: 0 });

    await expect(wing.caller.fleet.strike({ targetPlayerId: prey.playerId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    let outcome = null;
    for (let s = 1; s <= 60 && !outcome; s++) {
      const candidate = await fleetStrike(db, {
        leaderPlayerId: leader.playerId,
        targetPlayerId: prey.playerId,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        bounty: DEFAULT_BOUNTY_CONFIG,
        seed: s,
      });
      if (candidate.winner === "attacker") {
        outcome = candidate;
        break;
      }
      // escape/defender: reset the battlefield and keep searching seeds.
      await db.update(players).set({ pvpImmuneUntil: null, credits: 50_000 }).where(eq(players.id, prey.playerId));
      // A lost strike now stamps the LEADER's post-combat window too (bug #1:
      // an immune attacker can no longer strike) — clear it to keep searching.
      await db
        .update(players)
        .set({ xp: 250_000, level: 50, credits: 100_000, pvpImmuneUntil: null })
        .where(eq(players.id, leader.playerId));
      await arm(leader.playerId, { fighters: 2000, shields: 2000, torps: 200 });
      await arm(wing.playerId, { fighters: 1000, shields: 1000, torps: 100 });
      await arm(prey.playerId, { fighters: 10, shields: 10, torps: 0 });
      // Heal battle damage between attempts (hull never auto-heals).
      await db.update(ships).set({ hull: 1000 }).where(and(eq(ships.playerId, leader.playerId), eq(ships.active, true)));
      await db.update(ships).set({ hull: 1000 }).where(and(eq(ships.playerId, prey.playerId), eq(ships.active, true)));
    }
    expect(outcome, "expected a fleet win").not.toBeNull();

    // Credit loot went to the corp bank, zero-sum from the target.
    expect(outcome!.lootToCorp).toBeGreaterThan(0);
    const [heldCorp] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(heldCorp!.bankCredits).toBe(outcome!.lootToCorp);
    const [preyRow] = await db.select().from(players).where(eq(players.id, prey.playerId));
    expect(preyRow!.credits).toBe(50_000 - outcome!.lootToCorp);
    expect(preyRow!.pvpImmuneUntil).toBeInstanceOf(Date); // loser immunity

    // Attrition hit both fleet ships proportionally (leader carries ~2/3).
    expect(outcome!.memberAttrition).toHaveLength(2);
    const leaderLoss = outcome!.memberAttrition.find((m) => m.playerId === leader.playerId)!;
    const wingLoss = outcome!.memberAttrition.find((m) => m.playerId === wing.playerId)!;
    expect(leaderLoss.fighters).toBeGreaterThanOrEqual(wingLoss.fighters);
  });

  // ── 2026-08-04 live-playtest regressions ────────────────────────────────
  it("bug #1: an IMMUNE attacker cannot fleet-strike (a defense contract is not one-way invulnerability)", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    await leader.caller.corps.create({ name: `Cheats ${randomUUID().slice(0, 4)}` });
    await leader.caller.fleet.form();
    const prey = await enroll(g, 50_000);
    await arm(leader.playerId, { fighters: 2000, shields: 2000, torps: 200 });
    await arm(prey.playerId, { fighters: 10, shields: 10, torps: 0 });

    // Buy the exploit: two hours of immunity, then strike through a one-man fleet.
    const contract = new Date(Date.now() + 2 * 3600_000);
    await db.update(players).set({ pvpImmuneUntil: contract }).where(eq(players.id, leader.playerId));

    // Solo initiate has always blocked this; fleet.strike now says the same.
    await expect(leader.caller.combat.initiate({ targetPlayerId: prey.playerId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("immunity"),
    });
    await expect(leader.caller.fleet.strike({ targetPlayerId: prey.playerId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      // One message now, from the shared gate — the per-caller copies are
      // exactly what let this rule go missing on six other surfaces.
      message: expect.stringContaining("under immunity"),
    });
    // Nothing was looted or spent.
    const [preyRow] = await db.select().from(players).where(eq(players.id, prey.playerId));
    expect(preyRow!.credits).toBe(50_000);
  });

  it("bug #2: a lost strike stamps the STACKED window (never a raw overwrite)", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    await leader.caller.corps.create({ name: `Losers ${randomUUID().slice(0, 4)}` });
    await leader.caller.fleet.form();
    const prey = await enroll(g, 50_000);
    // Hopeless attacker: the leader loses the roll.
    await arm(leader.playerId, { fighters: 1, shields: 1, torps: 0 });
    await arm(prey.playerId, { fighters: 2000, shields: 2000, torps: 200 });

    const now = new Date();
    let lost = false;
    for (let s = 1; s <= 60 && !lost; s++) {
      await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, leader.playerId));
      await db.update(ships).set({ hull: 1000 }).where(and(eq(ships.playerId, leader.playerId), eq(ships.active, true)));
      const outcome = await fleetStrike(db, {
        leaderPlayerId: leader.playerId,
        targetPlayerId: prey.playerId,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        bounty: DEFAULT_BOUNTY_CONFIG,
        seed: s,
        now,
      });
      lost = outcome.winner === "defender";
    }
    expect(lost, "expected a defender win").toBe(true);

    // Exactly one post-combat window from `now` — the value stackImmunity
    // produces with no live window. (A LIVE window can never reach this path
    // any more: bug #1's gate turns immune attackers away at the door, and
    // the extend-never-replace math itself is covered in pvpSettlement.test.)
    const [leaderRow] = await db.select().from(players).where(eq(players.id, leader.playerId));
    expect(leaderRow!.pvpImmuneUntil!.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
  });

  it("bug #4: a fleet kill carries solo consequences — alignment, kills, deaths", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    await leader.caller.corps.create({ name: `Butchers ${randomUUID().slice(0, 4)}` });
    await leader.caller.fleet.form();
    const prey = await enroll(g, 50_000);
    await arm(leader.playerId, { fighters: 2000, shields: 2000, torps: 200 });
    await arm(prey.playerId, { fighters: 0, shields: 0, torps: 0 });
    await db.update(ships).set({ hull: 1 }).where(and(eq(ships.playerId, prey.playerId), eq(ships.active, true)));
    const [before] = await db.select().from(players).where(eq(players.id, leader.playerId));

    let killed = false;
    for (let s = 1; s <= 60 && !killed; s++) {
      const outcome = await fleetStrike(db, {
        leaderPlayerId: leader.playerId,
        targetPlayerId: prey.playerId,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        bounty: DEFAULT_BOUNTY_CONFIG,
        seed: s,
      });
      killed = outcome.defender.destroyed;
      if (!killed) {
        await db.update(players).set({ pvpImmuneUntil: null, credits: 50_000 }).where(eq(players.id, prey.playerId));
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, leader.playerId));
        await arm(leader.playerId, { fighters: 2000, shields: 2000, torps: 200 });
        await arm(prey.playerId, { fighters: 0, shields: 0, torps: 0 });
        await db.update(ships).set({ hull: 1 }).where(and(eq(ships.playerId, prey.playerId), eq(ships.active, true)));
        await db.update(ships).set({ hull: 1000 }).where(and(eq(ships.playerId, leader.playerId), eq(ships.active, true)));
      }
    }
    expect(killed, "expected a fleet kill").toBe(true);

    const [after] = await db.select().from(players).where(eq(players.id, leader.playerId));
    const [victim] = await db.select().from(players).where(eq(players.id, prey.playerId));
    expect(after!.alignment).not.toBe(before!.alignment); // murder moves alignment
    expect((after!.stats as Record<string, number>).kills).toBe(1); // on the record
    expect((victim!.stats as Record<string, number>).deaths).toBe(1);
  });

  it("gates: corp-mates protected, federation space protected", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: `Gated ${randomUUID().slice(0, 4)}` });
    await leader.caller.fleet.form();
    const mate = await enroll(g);
    await mate.caller.corps.join({ corpId: corp.id });

    await expect(leader.caller.fleet.strike({ targetPlayerId: mate.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("corp-mate"),
    });

    await db.update(sectors).set({ territory: "federation" }).where(eq(sectors.galaxyId, g));
    const outsider = await enroll(g);
    await expect(leader.caller.fleet.strike({ targetPlayerId: outsider.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("protected"),
    });
  });
});

describe("fleet.strike — the gates its solo sibling already enforced (v2.0.8)", () => {
  it("refuses a self-strike, so the corp bank can never be fed from nothing", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: `Solo ${randomUUID().slice(0, 4)}` });
    await leader.caller.fleet.form();
    await arm(leader.playerId, { fighters: 5_000, shields: 5_000, torps: 500 });
    const [before] = await db.select().from(players).where(eq(players.id, leader.playerId));

    await expect(leader.caller.fleet.strike({ targetPlayerId: leader.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("yourself"),
    });

    const [corpRow] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(corpRow!.bankCredits).toBe(0); // nothing minted into the bank
    const [after] = await db.select().from(players).where(eq(players.id, leader.playerId));
    expect(after!.credits).toBe(before!.credits); // and nothing taken from the wallet
  });

  it("honours the galaxy pvpEnabled kill switch", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    await leader.caller.corps.create({ name: `Switch ${randomUUID().slice(0, 4)}` });
    await leader.caller.fleet.form();
    await arm(leader.playerId, { fighters: 5_000, shields: 5_000, torps: 500 });
    const prey = await enroll(g);
    await db.update(galaxies).set({ pvpEnabled: false }).where(eq(galaxies.id, g));

    await expect(leader.caller.fleet.strike({ targetPlayerId: prey.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("PvP is disabled"),
    });
  });

  it("leaving the corp ends fleet membership — no corpless fleet leaders", async () => {
    const g = await fleetWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: `Exit ${randomUUID().slice(0, 4)}` });
    const { fleetId } = await leader.caller.fleet.form();
    const wing = await enroll(g);
    await wing.caller.corps.join({ corpId: corp.id });
    await wing.caller.fleet.join({ fleetId });

    // A member who leaves the corp drops out of the fleet.
    await wing.caller.corps.leave();
    expect(await wing.caller.fleet.my()).toBeNull();
    expect((await leader.caller.fleet.my())?.members).toHaveLength(1);

    // The leader leaving (last member → dissolve) takes the fleet with them.
    await leader.caller.corps.leave();
    expect(await leader.caller.fleet.my()).toBeNull();
    const prey = await enroll(g);
    await expect(leader.caller.fleet.strike({ targetPlayerId: prey.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("not in a fleet"),
    });
  });
});
