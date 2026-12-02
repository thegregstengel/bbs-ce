/**
 * Bounty leg — conflict spec §7 + item 18 two-step faction claims, over real
 * Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  bounties,
  bountyClaims,
  corps as corpsTable,
  createDb,
  galaxies,
  npcs,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedBountyConfig,
  seedCaptureConfig,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_BOUNTY_CONFIG, DEFAULT_MARKET_CATALOG, DEFAULT_SHIP_CATALOG, factionBountyAmount, initialPortStock } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";
import { fleetStrike } from "../repos/fleet.js";
import { assertDockedForMutation } from "../repos/docking.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Sector 0 = stardock (Federation registry), sector 2 = pirate haven (Syndicate registry). */
const PIRATE_HAVEN_SECTOR = 2;

async function bountyWorld() {
  const id = `bty-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: PIRATE_HAVEN_SECTOR, gridX: 2, gridY: 0, region: "middle" as const },
  ]);
  const stardock = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [dock] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Dock", archetype: "stardock" }).returning();
  await db.insert(portStock).values(initialPortStock(stardock, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: dock!.id, ...r })));
  const haven = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "pirate_haven")!;
  const [havenPort] = await db
    .insert(ports)
    .values({ galaxyId: id, sectorNumber: PIRATE_HAVEN_SECTOR, name: "Haven", archetype: "pirate_haven" })
    .returning();
  await db.insert(portStock).values(initialPortStock(haven, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: havenPort!.id, ...r })));
  return id;
}

async function enroll(galaxyId: string, credits = 100_000, sector = 0) {
  const uid = `bty-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Bty ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits, sectorNumber: sector }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function killNpc(playerId: string, galaxyId: string, npcType: string, tier = 2, sector = 0) {
  const [npc] = await db
    .insert(npcs)
    .values({ galaxyId, name: "Target", npcType, tier, sectorNumber: sector, stats: { fighters: 1, shields: 1, torps: 0 } })
    .returning();
  await db.update(ships).set({ fighters: 2000, shields: 2000, torps: 200 }).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  for (let s = 1; s <= 40; s++) {
    const outcome = await initiateCombat(db, {
      playerId,
      target: { kind: "npc", npcId: npc!.id },
      allowRetreat: false,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      market: DEFAULT_MARKET_CATALOG,
      bounty: DEFAULT_BOUNTY_CONFIG,
      seed: s,
    });
    if (outcome.npc?.killed) return outcome;
  }
  throw new Error("npc would not die");
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "bty-tests");
  await seedShipCatalog(db, "bty-tests");
  await seedCaptureConfig(db, "bty-tests");
  await seedBountyConfig(db, "bty-tests");
});

describe("bounty.post", () => {
  it("posts with a 10% fee at a bounty office, bounds enforced, no self-target", async () => {
    const g = await bountyWorld();
    const poster = await enroll(g);
    const target = await enroll(g);

    const posted = await poster.caller.bounty.post({ targetPlayerId: target.playerId, amount: 10_000 });
    expect(posted.total).toBe(11_000);
    expect(posted.player.credits).toBe(89_000);

    const board = await poster.caller.bounty.board();
    expect(board.bounties).toHaveLength(1);
    expect(board.bounties[0]).toMatchObject({
      targetPlayerId: target.playerId,
      source: "player",
      amount: 10_000,
      postedByMe: true,
      onMe: false,
    });
    expect(board.claims).toHaveLength(0);
    const targetBoard = await target.caller.bounty.board();
    expect(targetBoard.bounties[0]).toMatchObject({ onMe: true, postedByMe: false });
    expect(targetBoard.totalOnMe).toBe(10_000);

    await expect(poster.caller.bounty.post({ targetPlayerId: poster.playerId, amount: 1_000 })).rejects.toMatchObject({
      message: expect.stringContaining("yourself"),
    });
    await expect(poster.caller.bounty.post({ targetPlayerId: target.playerId, amount: 100 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    // Away from the office: rejected.
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, poster.playerId));
    await expect(poster.caller.bounty.post({ targetPlayerId: target.playerId, amount: 1_000 })).rejects.toMatchObject({
      message: expect.stringContaining("office"),
    });
  });
});

/** Beat a player in PvP, retrying seeds until the attacker wins. */
async function pvpWin(hunterPlayerId: string, preyPlayerId: string) {
  await db
    .update(ships)
    .set({ fighters: 3000, shields: 3000, torps: 300 })
    .where(and(eq(ships.playerId, hunterPlayerId), eq(ships.active, true)));
  // killNpc may have armed the prey — dial them back down so the hunter wins fast.
  await db
    .update(ships)
    .set({ fighters: 10, shields: 10, torps: 0 })
    .where(and(eq(ships.playerId, preyPlayerId), eq(ships.active, true)));
  for (let s = 1; s <= 40; s++) {
    const candidate = await initiateCombat(db, {
      playerId: hunterPlayerId,
      target: { kind: "player", playerId: preyPlayerId },
      allowRetreat: false,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      market: DEFAULT_MARKET_CATALOG,
      bounty: DEFAULT_BOUNTY_CONFIG,
      seed: s,
    });
    if (candidate.result.winner === "attacker") return candidate;
    await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, preyPlayerId));
  }
  throw new Error("hunter could not win");
}

describe("collection on PvP win (item 18 two-step)", () => {
  it("player bounties pay cash instantly; FACTION bounties become claims, not credits — in the same fight", async () => {
    const g = await bountyWorld();
    const poster = await enroll(g);
    const hunter = await enroll(g, 100_000, 1);
    const outlaw = await enroll(g, 50_000, 1);
    await poster.caller.bounty.post({ targetPlayerId: outlaw.playerId, amount: 20_000 });
    // Federation heat on the outlaw: T3 patrol kill → 500×4×√1 = 2000.
    await killNpc(outlaw.playerId, g, "PATROL", 3, 1);
    const heat = factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 1);

    const outcome = await pvpWin(hunter.playerId, outlaw.playerId);
    // Cash at the kill: ONLY the player-posted head money.
    expect(outcome.bountyCollected).toBe(20_000);
    // The faction bounty became a registry claim (Federation → sector 0 stardock).
    expect(outcome.bountyClaims).toEqual([{ faction: "federation", amount: heat, registrySector: 0 }]);
    // Wallet check: loot + player bounty landed, the claim did NOT.
    expect(outcome.attacker.player.credits).toBe(100_000 + outcome.lootCredits + 20_000);

    // Both bounty rows are settled; the claim row is open and flavored.
    const rows = await db.select().from(bounties).where(eq(bounties.targetPlayerId, outlaw.playerId));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ status: "collected", collectedByPlayerId: hunter.playerId });
    const [claim] = await db.select().from(bountyClaims).where(eq(bountyClaims.hunterPlayerId, hunter.playerId));
    expect(claim).toMatchObject({
      galaxyId: g,
      faction: "federation",
      amount: heat,
      sourcePlayerId: outlaw.playerId,
      redeemedAt: null,
    });
    expect(claim!.sourceHandle).toBeTruthy();

    // Board surface: the hunter sees the claim group, not redeemable from sector 1.
    const board = await hunter.caller.bounty.board();
    expect(board.claims).toEqual([
      { faction: "federation", total: heat, count: 1, registrySector: 0, redeemableHere: false },
    ]);
  });
});

describe("bounty.redeemClaims", () => {
  it("gates on the issuing registry sector, pays + marks once, and claims never expire", async () => {
    const g = await bountyWorld();
    const hunter = await enroll(g, 100_000, 1);
    const outlaw = await enroll(g, 50_000, 1);
    await killNpc(outlaw.playerId, g, "PATROL", 3, 1);
    const heat = factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 1);
    await pvpWin(hunter.playerId, outlaw.playerId);

    // Wrong sector (no registry here): refused.
    await expect(hunter.caller.bounty.redeemClaims({ faction: "federation" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Registry"),
    });
    // Wrong faction's registry (pirate haven ≠ federation claims): refused.
    await db.update(players).set({ sectorNumber: PIRATE_HAVEN_SECTOR }).where(eq(players.id, hunter.playerId));
    await expect(hunter.caller.bounty.redeemClaims({ faction: "federation" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    // Right registry, wrong faction claims: nothing to pay (no error, no cash).
    const empty = await hunter.caller.bounty.redeemClaims({ faction: "pirate" });
    expect(empty).toMatchObject({ paid: 0, count: 0 });

    // No expiry: even a month-old claim survives the lazy expiry sweep.
    await db
      .update(bountyClaims)
      .set({ createdAt: new Date(Date.now() - 30 * 86_400_000) })
      .where(eq(bountyClaims.hunterPlayerId, hunter.playerId));
    const staleBoard = await hunter.caller.bounty.board(); // board runs the bounty sweep
    expect(staleBoard.claims).toHaveLength(1);

    // At the Federation registry: pays the wallet, stamps redeemedAt, feeds privately.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, hunter.playerId));
    const [before] = await db.select().from(players).where(eq(players.id, hunter.playerId));
    const paid = await hunter.caller.bounty.redeemClaims({ faction: "federation" });
    expect(paid).toMatchObject({ paid: heat, count: 1 });
    expect(paid.player.credits).toBe(before!.credits + heat);
    const openAfter = await db
      .select()
      .from(bountyClaims)
      .where(and(eq(bountyClaims.hunterPlayerId, hunter.playerId), isNull(bountyClaims.redeemedAt)));
    expect(openAfter).toHaveLength(0);

    // Idempotent: the second redeem pays nothing.
    const again = await hunter.caller.bounty.redeemClaims({ faction: "federation" });
    expect(again).toMatchObject({ paid: 0, count: 0 });
    expect(again.player.credits).toBe(paid.player.credits);
  });

  it("pirate claims redeem at the pirate haven, found via the ports archetype", async () => {
    const g = await bountyWorld();
    const hunter = await enroll(g, 100_000, 1);
    const outlaw = await enroll(g, 50_000, 1);
    // Pirate heat on the outlaw: T2 pirate kill.
    await killNpc(outlaw.playerId, g, "PIRATE", 2, 1);
    const heat = factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 2, 1);
    const outcome = await pvpWin(hunter.playerId, outlaw.playerId);
    expect(outcome.bountyClaims).toEqual([{ faction: "pirate", amount: heat, registrySector: PIRATE_HAVEN_SECTOR }]);

    // The Sector 0 stardock does NOT redeem Syndicate claims.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, hunter.playerId));
    await expect(hunter.caller.bounty.redeemClaims({ faction: "pirate" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Haven"),
    });

    await db.update(players).set({ sectorNumber: PIRATE_HAVEN_SECTOR }).where(eq(players.id, hunter.playerId));
    const board = await hunter.caller.bounty.board();
    expect(board.claims).toEqual([
      { faction: "pirate", total: heat, count: 1, registrySector: PIRATE_HAVEN_SECTOR, redeemableHere: true },
    ]);
    const paid = await hunter.caller.bounty.redeemClaims({ faction: "pirate" });
    expect(paid).toMatchObject({ paid: heat, count: 1 });
  });
});

describe("fleet kills (item 18)", () => {
  it("the LEADER earns the faction claim personally — fleet loot goes to the corp bank, claims never do", async () => {
    const g = await bountyWorld();
    const leader = await enroll(g, 100_000, 1);
    const { corp } = await leader.caller.corps.create({ name: `Claims ${randomUUID().slice(0, 4)}` });
    const wing = await enroll(g, 100_000, 1);
    await wing.caller.corps.join({ corpId: corp.id });
    const { fleetId } = await leader.caller.fleet.form();
    await wing.caller.fleet.join({ fleetId });

    const prey = await enroll(g, 50_000, 1);
    await killNpc(prey.playerId, g, "PATROL", 3, 1); // federation heat on the prey
    const heat = factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 1);
    // Re-arm after the NPC fight: the prey must lose to the fleet.
    await db.update(ships).set({ fighters: 10, shields: 10, torps: 0 }).where(and(eq(ships.playerId, prey.playerId), eq(ships.active, true)));
    await db
      .update(ships)
      .set({ fighters: 3000, shields: 3000, torps: 300 })
      .where(and(eq(ships.playerId, leader.playerId), eq(ships.active, true)));

    let won = false;
    for (let s = 1; s <= 60 && !won; s++) {
      const candidate = await fleetStrike(db, {
        leaderPlayerId: leader.playerId,
        targetPlayerId: prey.playerId,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        bounty: DEFAULT_BOUNTY_CONFIG,
        seed: s,
      });
      if (candidate.winner === "attacker") won = true;
      else {
        await db.update(players).set({ pvpImmuneUntil: null, credits: 50_000 }).where(eq(players.id, prey.playerId));
        // A lost strike stamps the LEADER's window too (an immune attacker
        // can no longer strike) — clear it to keep searching seeds.
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, leader.playerId));
      }
    }
    expect(won).toBe(true);

    const claims = await db.select().from(bountyClaims).where(eq(bountyClaims.galaxyId, g));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ hunterPlayerId: leader.playerId, faction: "federation", amount: heat, redeemedAt: null });
    // The corp bank never sees claim money; the leader redeems it in person.
    const [corpRow] = await db.select().from(corpsTable).where(eq(corpsTable.id, corp.id));
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, leader.playerId));
    const paid = await leader.caller.bounty.redeemClaims({ faction: "federation" });
    expect(paid).toMatchObject({ paid: heat, count: 1 });
    const [corpAfter] = await db.select().from(corpsTable).where(eq(corpsTable.id, corp.id));
    expect(corpAfter!.bankCredits).toBe(corpRow!.bankCredits);
  });
});

describe("faction heat", () => {
  it("patrol kills stack federation bounties by √kills; payoff clears at the office", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 1_000_000);

    await killNpc(a.playerId, g, "PATROL", 3);
    let [heat] = await db
      .select()
      .from(bounties)
      .where(and(eq(bounties.targetPlayerId, a.playerId), eq(bounties.source, "federation"), eq(bounties.status, "active")));
    expect(heat!.amount).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 1)); // 500×4×1 = 2000
    expect(heat!.expiresAt).toBeNull(); // never expires

    await killNpc(a.playerId, g, "PATROL", 3);
    [heat] = await db
      .select()
      .from(bounties)
      .where(and(eq(bounties.targetPlayerId, a.playerId), eq(bounties.source, "federation"), eq(bounties.status, "active")));
    expect(heat!.amount).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 2)); // 500×4×√2 = 2828

    const payoff = await a.caller.bounty.payoff({ source: "federation" });
    expect(payoff.paid).toBe(heat!.amount);
    const remaining = await db
      .select()
      .from(bounties)
      .where(and(eq(bounties.targetPlayerId, a.playerId), eq(bounties.status, "active")));
    expect(remaining).toHaveLength(0);
  });
});

describe("settling clears the slate (#411)", () => {
  const activeFed = async (playerId: string) =>
    (
      await db
        .select()
        .from(bounties)
        .where(and(eq(bounties.targetPlayerId, playerId), eq(bounties.source, "federation"), eq(bounties.status, "active")))
    )[0];

  it("after a payoff, the next patrol kill posts a FIRST-kill bounty — and the raw kill counter survives for awards", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 1_000_000);
    await killNpc(a.playerId, g, "PATROL", 3);
    await killNpc(a.playerId, g, "PATROL", 3);
    expect((await activeFed(a.playerId))!.amount).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 2));

    await a.caller.bounty.payoff({ source: "federation" });
    await killNpc(a.playerId, g, "PATROL", 3);
    expect((await activeFed(a.playerId))!.amount).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 1));

    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect((row!.stats as Record<string, number>).federationKills).toBe(3); // season stats untouched
  });

  it("an arrest at dock settles the heat too", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 1_000_000);
    await killNpc(a.playerId, g, "PATROL", 3);
    await killNpc(a.playerId, g, "PATROL", 3);

    // A docked service at Stardock with a live warrant = arrest (wallet seized, warrant cleared).
    await expect(assertDockedForMutation(db, { playerId: a.playerId })).rejects.toMatchObject({ gameCode: "ARRESTED_AT_DOCK" });
    expect(await activeFed(a.playerId)).toBeUndefined();

    await killNpc(a.playerId, g, "PATROL", 3);
    expect((await activeFed(a.playerId))!.amount).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 3, 1));
  });
});

describe("bounty.payoff — in person, at the ISSUING registry, docking-gated", () => {
  it("a federation warrant settles only at Stardock; the Haven refuses it; no arrest spectacle on a voluntary payoff", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, PIRATE_HAVEN_SECTOR);
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 4_000 });

    // At the pirate haven (a registry — but the WRONG one): refused, nothing paid.
    await expect(a.caller.bounty.payoff({ source: "federation" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Stardock"),
    });
    expect((await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits).toBe(50_000);

    // At Stardock: paid off through the payoff itself — not an arrest.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    const paid = await a.caller.bounty.payoff({ source: "federation" });
    expect(paid.paid).toBe(4_000);
    expect(paid.player.credits).toBe(46_000);
    const arrests = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "PlayerArrestedAtDock")));
    expect(arrests).toHaveLength(0);
  });

  it("a syndicate warrant settles at the Pirate Haven, not Stardock", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, 0);
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 3_000 });
    await expect(a.caller.bounty.payoff({ source: "pirate_syndicate" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await db.update(players).set({ sectorNumber: PIRATE_HAVEN_SECTOR }).where(eq(players.id, a.playerId));
    expect((await a.caller.bounty.payoff({ source: "pirate_syndicate" })).paid).toBe(3_000);
  });

  it("surrender at the registry (#410): a captain the Stardock refuses can still settle its warrant — and nothing else", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, 0);
    await db.update(players).set({ alignment: -1_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 2_000 });

    const paid = await a.caller.bounty.payoff({ source: "federation" });
    expect(paid.paid).toBe(2_000);
    expect(paid.player.credits).toBe(48_000);
    const [bounty] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, a.playerId));
    expect(bounty!.status).toBe("paid_off");

    // The waiver is the payoff only: every other dock is still refused.
    await expect(assertDockedForMutation(db, { playerId: a.playerId })).rejects.toMatchObject({ gameCode: "DOCKING_DENIED" });
  });

  it("surrender works at the Pirate Haven too: a lawful captain settles syndicate heat", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, PIRATE_HAVEN_SECTOR);
    await db.update(players).set({ alignment: 1_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 3_000 });
    expect((await a.caller.bounty.payoff({ source: "pirate_syndicate" })).paid).toBe(3_000);
    await expect(assertDockedForMutation(db, { playerId: a.playerId })).rejects.toMatchObject({ gameCode: "DOCKING_DENIED" });
  });

  it("the waiver is per faction: a refused captain can't pay the OTHER faction's warrant there", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, 0);
    await db.update(players).set({ alignment: -1_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 2_000 });
    await expect(a.caller.bounty.payoff({ source: "pirate_syndicate" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

/**
 * #581: #410 opened the payoff MUTATION to a refused captain, but the client
 * reaches the Pay Off button through the starport screen (`screens.port`),
 * whose read gate still refused them — "Starport Unavailable", no Bounty
 * Board, no way to pay. The screen now opens registry-only for exactly the
 * captains the payoff waiver covers.
 */
describe("surrender at the registry — the screen path (#581)", () => {
  it("Federation: a refused wanted captain opens Stardock registry-only, sees where to pay, pays — end to end", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, 0);
    await db.update(players).set({ alignment: -1_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 2_000 });

    // The dock screen opens — no services, flagged registry-only, with the reason.
    const screen = await a.caller.screens.port();
    expect(screen.ports).toHaveLength(1);
    const dock = screen.ports[0]!;
    expect(dock.archetype).toBe("stardock");
    expect(dock.services).toEqual([]);
    expect(dock.quotes).toEqual([]);
    expect(dock.registryOnly).toMatchObject({ faction: "federation", reason: expect.stringContaining("Stardock") });

    // The board names the warrant, its registry, and that it is payable HERE.
    const board = await a.caller.bounty.board();
    expect(board.payoffs).toEqual([
      expect.objectContaining({ source: "federation", faction: "federation", amount: 2_000, registrySector: 0, payableHere: true }),
    ]);

    const paid = await a.caller.bounty.payoff({ source: "federation" });
    expect(paid.paid).toBe(2_000);

    // Warrant settled: the waiver is gone — the capital refuses the screen again.
    await expect(a.caller.screens.port()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await a.caller.bounty.board()).payoffs).toEqual([]);
  });

  it("Pirate: a lawful captain with syndicate heat opens the Haven registry-only and pays", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, PIRATE_HAVEN_SECTOR);
    await db.update(players).set({ alignment: 1_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 3_000 });

    const screen = await a.caller.screens.port();
    expect(screen.ports[0]!.registryOnly).toMatchObject({ faction: "pirate" });
    expect(screen.ports[0]!.services).toEqual([]);
    expect((await a.caller.bounty.board()).payoffs).toEqual([
      expect.objectContaining({ source: "pirate_syndicate", faction: "pirate", registrySector: PIRATE_HAVEN_SECTOR, payableHere: true }),
    ]);
    expect((await a.caller.bounty.payoff({ source: "pirate_syndicate" })).paid).toBe(3_000);
    await expect(a.caller.screens.port()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("no warrant from THIS capital = no waiver: a refused captain owing the other faction is still turned away", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, 0);
    await db.update(players).set({ alignment: -1_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "pirate_syndicate", amount: 2_000 });
    await expect(a.caller.screens.port()).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The board still names where to pay — and that it isn't here.
    expect((await a.caller.bounty.board()).payoffs).toEqual([
      expect.objectContaining({ source: "pirate_syndicate", registrySector: PIRATE_HAVEN_SECTOR, payableHere: false }),
    ]);
  });

  it("a welcome captain's screen is unchanged (no registryOnly flag, full services)", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 50_000, 0);
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 2_000 });
    const screen = await a.caller.screens.port();
    expect(screen.ports[0]!.registryOnly).toBeUndefined();
    expect(screen.ports[0]!.services.length).toBeGreaterThan(0);
  });

  it("a refused captain short on wallet can withdraw at the registry to fund the payoff — and nothing else", async () => {
    const g = await bountyWorld();
    const a = await enroll(g, 500, 0);
    await db.update(players).set({ alignment: -1_000, bankCredits: 10_000 }).where(eq(players.id, a.playerId));
    await db.insert(bounties).values({ galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 2_000 });
    await expect(a.caller.bounty.payoff({ source: "federation" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("2000"),
    });
    await a.caller.bank.withdraw({ amount: 5_000 });
    expect((await a.caller.bounty.payoff({ source: "federation" })).paid).toBe(2_000);
    // Deposits stay refused (the waiver never covered them).
    await expect(a.caller.bank.deposit({ amount: 100 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
