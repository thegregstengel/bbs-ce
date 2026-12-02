/**
 * admin.players — the operator's player desk (v1→v2 gap inventory #11–#15).
 *
 * Before this, "who is playing", "what does this captain own", and every
 * remedy short of a ban meant hand-written SQL against prod. The suite holds
 * the guardrails that make the desk safe to hand an operator: the admin gate,
 * an audit row per mutation, the name-typed confirm on all three destructive
 * paths, the reset's promise that LIFETIME stats survive, and deletion's
 * idempotency.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  bounties,
  createDb,
  galaxies,
  gameLog,
  planets,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  shipCargo,
  ships,
  users,
  type Db,
} from "@bbs/db";
import { createCallerFactory, type RequestContext } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function authAdminStub() {
  const deleted: string[] = [];
  return { deleted, deleteUser: async (uid: string) => void deleted.push(uid) };
}

function callerFor(uid: string, authAdmin?: RequestContext["authAdmin"]) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
    ...(authAdmin ? { authAdmin } : {}),
  });
}

async function admin(authAdmin?: RequestContext["authAdmin"]) {
  const uid = `desk-adm-${randomUUID().slice(0, 14)}`;
  await callerFor(uid).player.bootstrap({ displayName: `Adm ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller: callerFor(uid, authAdmin) };
}

async function deskWorld(maxPlayers = 100) {
  const id = `desk-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({
    id,
    galaxyId: id,
    name: id,
    status: "active",
    createdBy: "test",
    maxPlayers,
    endAt: new Date(Date.now() + 10 * 86_400_000),
  });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  return { id };
}

async function captain(galaxyId: string) {
  const uid = `desk-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  const displayName = `Desk${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  await caller.player.bootstrap({ displayName });
  await db.update(users).set({ email: `${uid}@example.com` }).where(eq(users.id, uid));
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id, handle: player.handle };
}

/**
 * A corp with this captain as leader, written straight to the tables: the
 * console never creates corps, and the level gate on corps.create has nothing
 * to do with what the desk reads or what detachSocial does on the way out.
 */
async function joinNewCorp(galaxyId: string, leaderPlayerId: string, memberPlayerIds: string[] = []) {
  const { corps, corpMembers } = await import("@bbs/db");
  const [corp] = await db
    .insert(corps)
    .values({ galaxyId, name: `Desk Corp ${randomUUID().replace(/-/g, "").slice(0, 10)}`, leaderPlayerId, foundedByPlayerId: leaderPlayerId })
    .returning();
  await db.insert(corpMembers).values([
    { corpId: corp!.id, playerId: leaderPlayerId, role: "leader" },
    ...memberPlayerIds.map((playerId) => ({ corpId: corp!.id, playerId, role: "member" as const })),
  ]);
  for (const playerId of [leaderPlayerId, ...memberPlayerIds]) {
    await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, playerId));
  }
  return corp!;
}

async function latestAudit(action: string, targetId: string) {
  const [row] = await db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.action, action), eq(auditLog.targetId, targetId)))
    .orderBy(desc(auditLog.occurredAt), desc(auditLog.id))
    .limit(1);
  return row;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "desk-tests");
  await seedShipCatalog(db, "desk-tests");
});

describe("the gate", () => {
  it("every surface on the desk is admin-only", async () => {
    const w = await deskWorld();
    const nobody = await captain(w.id);
    await expect(nobody.caller.admin.players.roster({ galaxyId: w.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(nobody.caller.admin.players.dossier({ playerId: nobody.playerId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      nobody.caller.admin.players.forceLeave({ playerId: nobody.playerId, reason: "self-serve", confirmName: nobody.handle })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      nobody.caller.admin.players.reset({ playerId: nobody.playerId, reason: "self-serve", confirmName: nobody.handle })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      nobody.caller.admin.players.deleteAccount({ playerId: nobody.playerId, confirmName: nobody.handle })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The attempts changed nothing.
    const [still] = await db.select().from(players).where(eq(players.id, nobody.playerId));
    expect(still!.leftAt).toBeNull();
  });
});

describe("season roster (#11)", () => {
  it("lists the galaxy with season meta, corp names and last-activity", async () => {
    const a = await admin();
    const w = await deskWorld(50);
    const one = await captain(w.id);
    const two = await captain(w.id);

    // One captain has played; the other has not touched the galaxy.
    await one.caller.nav.scan({ radius: 1 });
    // The corp names a member (built directly — the roster only reads it).
    await joinNewCorp(w.id, one.playerId);

    const roster = await a.caller.admin.players.roster({ galaxyId: w.id, sort: "lastActive" });
    expect(roster.season).toMatchObject({ id: w.id, status: "active", playerCount: 2, everJoined: 2, maxPlayers: 50 });
    expect(roster.season.daysRemaining).toBeGreaterThan(8);

    type RosterRow = (typeof roster.players)[number];
    const byId = new Map<string, RosterRow>(roster.players.map((p: RosterRow) => [p.id, p]));
    const first = byId.get(one.playerId)!;
    expect(first).toMatchObject({ handle: one.handle, level: 1, active: true, kills: 0, deaths: 0 });
    expect(first.credits).toBeGreaterThan(0);
    expect(first.corpName).toBeTruthy();
    expect(first.lastActiveAt).not.toBeNull();
    // Sorted most-recent-first: the captain who acted leads.
    expect(roster.players[0]!.id).toBe(one.playerId);

    const quiet = byId.get(two.playerId)!;
    expect(quiet.corpName).toBeNull();

    // Departed captains are hidden unless asked for.
    await a.caller.admin.players.forceLeave({ playerId: two.playerId, reason: "roster test", confirmName: two.handle });
    const live = await a.caller.admin.players.roster({ galaxyId: w.id });
    expect(live.players.map((p: RosterRow) => p.id)).toEqual([one.playerId]);
    expect(live.season).toMatchObject({ playerCount: 1, everJoined: 2 });
    const all = await a.caller.admin.players.roster({ galaxyId: w.id, includeLeft: true });
    expect(all.players.map((p: RosterRow) => p.id).sort()).toEqual([one.playerId, two.playerId].sort());
    expect(all.players.find((p: RosterRow) => p.id === two.playerId)!.active).toBe(false);
  });

  it("pages by cursor and refuses an unknown galaxy", async () => {
    const a = await admin();
    const w = await deskWorld();
    await captain(w.id);
    await captain(w.id);

    const page1 = await a.caller.admin.players.roster({ galaxyId: w.id, limit: 1, sort: "handle" });
    expect(page1.players).toHaveLength(1);
    expect(page1.nextCursor).toBe(1);
    const page2 = await a.caller.admin.players.roster({ galaxyId: w.id, limit: 1, sort: "handle", cursor: 1 });
    expect(page2.players).toHaveLength(1);
    expect(page2.players[0]!.id).not.toBe(page1.players[0]!.id);

    await expect(a.caller.admin.players.roster({ galaxyId: "no-such-galaxy" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("dossier (#12)", () => {
  it("returns the whole support view in one call", async () => {
    const a = await admin();
    const w = await deskWorld();
    const target = await captain(w.id);
    const hunter = await captain(w.id);

    // Give the dossier something to show: a hull with cargo, a planet, head money.
    const [ship] = await db.select().from(ships).where(eq(ships.playerId, target.playerId));
    await db.insert(shipCargo).values({ shipId: ship!.id, commodity: "ore", units: 12, avgCost: 40 });
    const [planet] = await db
      .insert(planets)
      .values({ galaxyId: w.id, sectorNumber: 1, name: "Dossier Rock", planetType: "terran", ownerPlayerId: target.playerId, claimedAt: new Date() })
      .returning();
    await db.insert(bounties).values({
      galaxyId: w.id,
      targetPlayerId: target.playerId,
      source: "player",
      postedByPlayerId: hunter.playerId,
      amount: 25_000,
      status: "active",
    });
    await target.caller.nav.scan({ radius: 1 }); // one game_log row → lastAction

    const d = await a.caller.admin.players.dossier({ playerId: target.playerId });

    expect(d.account).toMatchObject({ userId: target.uid, email: `${target.uid}@example.com` });
    expect(d.player).toMatchObject({ handle: target.handle, galaxyId: w.id, level: 1, active: true });
    expect(d.player.lastAction).not.toBeNull();
    expect(d.bans).toEqual([]);
    expect(d.corp).toBeNull();

    expect(d.ships).toHaveLength(1);
    expect(d.ships[0]).toMatchObject({ id: ship!.id, active: true });
    expect(d.ships[0]!.cargo).toEqual([{ commodity: "ore", units: 12, contraband: false, avgCost: 40 }]);

    expect(d.planets.map((p: (typeof d.planets)[number]) => p.id)).toEqual([planet!.id]);
    expect(d.bounties.onHead).toHaveLength(1);
    expect(d.bounties.onHead[0]).toMatchObject({ amount: 25_000, postedBy: hunter.handle });
    expect(d.bounties.posted).toEqual([]);

    // The hunter's side of the same bounty.
    const h = await a.caller.admin.players.dossier({ playerId: hunter.playerId });
    expect(h.bounties.posted).toHaveLength(1);
    expect(h.bounties.posted[0]).toMatchObject({ amount: 25_000, target: target.handle });

    await expect(a.caller.admin.players.dossier({ playerId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("surfaces a live ban", async () => {
    const a = await admin();
    const w = await deskWorld();
    const target = await captain(w.id);
    await a.caller.admin.bans.ban({
      playerId: target.playerId,
      reason: "dossier ban check",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const d = await a.caller.admin.players.dossier({ playerId: target.playerId });
    expect(d.bans).toHaveLength(1);
    expect(d.bans[0]).toMatchObject({ reason: "dossier ban check", createdBy: a.uid });
  });
});

describe("force-leave (#13)", () => {
  it("refuses without the typed name, then ends the enrollment and audits it", async () => {
    const a = await admin();
    const w = await deskWorld();
    const target = await captain(w.id);

    await expect(
      a.caller.admin.players.forceLeave({ playerId: target.playerId, reason: "wedged", confirmName: "not the name" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [untouched] = await db.select().from(players).where(eq(players.id, target.playerId));
    expect(untouched!.leftAt).toBeNull();

    const result = await a.caller.admin.players.forceLeave({
      playerId: target.playerId,
      reason: "stuck in a sector with no exits",
      confirmName: target.handle,
    });
    expect(result).toMatchObject({ ok: true, handle: target.handle, galaxyId: w.id });

    const [left] = await db.select().from(players).where(eq(players.id, target.playerId));
    expect(left!.leftAt).not.toBeNull();
    // The one existing leave path ran: lifetime stats got the seasons-played tick.
    const [user] = await db.select().from(users).where(eq(users.id, target.uid));
    expect((user!.lifetimeStats as Record<string, number>).seasonsPlayed).toBe(1);

    const row = await latestAudit("player.forceLeave", target.playerId);
    expect(row).toMatchObject({ actorUserId: a.uid, targetKind: "player" });
    expect(row!.before).toMatchObject({ handle: target.handle, galaxyId: w.id });
    expect(row!.after).toMatchObject({ reason: "stuck in a sector with no exits", forced: false });

    // Twice is refused — there is no enrollment left to end.
    await expect(
      a.caller.admin.players.forceLeave({ playerId: target.playerId, reason: "again", confirmName: target.handle })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("refuses a corp leader with members unless forced", async () => {
    const a = await admin();
    const w = await deskWorld();
    const leader = await captain(w.id);
    const member = await captain(w.id);
    await joinNewCorp(w.id, leader.playerId, [member.playerId]);

    await expect(
      a.caller.admin.players.forceLeave({ playerId: leader.playerId, reason: "wedged", confirmName: leader.handle })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await a.caller.admin.players.forceLeave({
      playerId: leader.playerId,
      reason: "wedged; corp is collateral",
      confirmName: leader.handle,
      force: true,
    });
    const [left] = await db.select().from(players).where(eq(players.id, leader.playerId));
    expect(left!.leftAt).not.toBeNull();
    const row = await latestAudit("player.forceLeave", leader.playerId);
    expect(row!.after).toMatchObject({ forced: true });
  });
});

describe("reset (#14)", () => {
  it("re-seeds the season, PRESERVES lifetime stats, and audits the wipe", async () => {
    const a = await admin();
    const w = await deskWorld();
    const target = await captain(w.id);
    const rival = await captain(w.id);

    // Dirty the season: credits, xp, level, a planet, cargo, head money.
    const lifetimeBefore = { kills: 7, seasonsPlayed: 3, creditsEarned: 999 };
    await db.update(users).set({ lifetimeStats: lifetimeBefore }).where(eq(users.id, target.uid));
    await db
      .update(players)
      .set({ credits: 9_000_000, bankCredits: 500_000, xp: 40_000, level: 9, alignment: -400, sectorNumber: 1, stats: { kills: 11, tradesCompleted: 30 } })
      .where(eq(players.id, target.playerId));
    const [ship] = await db.select().from(ships).where(eq(ships.playerId, target.playerId));
    await db.insert(shipCargo).values({ shipId: ship!.id, commodity: "ore", units: 40, avgCost: 10 });
    const [planet] = await db
      .insert(planets)
      .values({ galaxyId: w.id, sectorNumber: 1, name: "Tainted Rock", planetType: "terran", ownerPlayerId: target.playerId, claimedAt: new Date(), vaultCredits: 1000 })
      .returning();
    const [bounty] = await db
      .insert(bounties)
      .values({ galaxyId: w.id, targetPlayerId: target.playerId, source: "player", postedByPlayerId: rival.playerId, amount: 5000, status: "active" })
      .returning();

    await expect(
      a.caller.admin.players.reset({ playerId: target.playerId, reason: "exploit", confirmName: "wrong" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [stillDirty] = await db.select().from(players).where(eq(players.id, target.playerId));
    expect(stillDirty!.credits).toBe(9_000_000);

    const result = await a.caller.admin.players.reset({
      playerId: target.playerId,
      reason: "duped credits via the port stock rollover",
      confirmName: target.handle,
    });
    expect(result.summary).toMatchObject({ ships: 1, cargoLots: 1, planets: 1, bountiesExpired: 1 });

    const [fresh] = await db.select().from(players).where(eq(players.id, target.playerId));
    expect(fresh).toMatchObject({ xp: 0, level: 1, bankCredits: 0, alignment: 0, sectorNumber: 0, corpId: null });
    expect(fresh!.credits).toBeLessThan(100_000); // back to the schema default seed
    expect(fresh!.stats).toEqual({});
    expect(fresh!.leftAt).toBeNull(); // still enrolled — a reset is not a departure
    expect(fresh!.handle).toBe(target.handle);
    expect(fresh!.turns).toBe(fresh!.maxTurns);

    // THE promise: lifetime stats survive, untouched by the tainted counters.
    const [user] = await db.select().from(users).where(eq(users.id, target.uid));
    expect(user!.lifetimeStats).toEqual(lifetimeBefore);

    // Exactly one starter hull, no cargo; the planet is released; the bounty expired.
    const hulls = await db.select().from(ships).where(eq(ships.playerId, target.playerId));
    expect(hulls).toHaveLength(1);
    expect(hulls[0]!.active).toBe(true);
    expect(await db.select().from(shipCargo).where(eq(shipCargo.shipId, hulls[0]!.id))).toHaveLength(0);
    const [released] = await db.select().from(planets).where(eq(planets.id, planet!.id));
    expect(released).toMatchObject({ ownerPlayerId: null, claimedAt: null, vaultCredits: 0, isStarbase: false });
    const [expired] = await db.select().from(bounties).where(eq(bounties.id, bounty!.id));
    expect(expired!.status).toBe("expired");

    // The captain can still play from the fresh spawn.
    expect(await target.caller.nav.scan({ radius: 1 })).toMatchObject({ player: { sectorNumber: 0 } });

    const row = await latestAudit("player.reset", target.playerId);
    expect(row).toMatchObject({ actorUserId: a.uid, targetKind: "player" });
    expect(row!.before).toMatchObject({ handle: target.handle, credits: 9_000_000, level: 9 });
    expect(row!.after).toMatchObject({ reason: "duped credits via the port stock rollover" });
  });

  it("refuses a captain who already left the season", async () => {
    const a = await admin();
    const w = await deskWorld();
    const target = await captain(w.id);
    await a.caller.admin.players.forceLeave({ playerId: target.playerId, reason: "bye", confirmName: target.handle });
    await expect(
      a.caller.admin.players.reset({ playerId: target.playerId, reason: "too late", confirmName: target.handle })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("account deletion (#15)", () => {
  it("refuses without the typed handle, then scrubs, audits, and is idempotent", async () => {
    const auth = authAdminStub();
    const a = await admin(auth);
    const w = await deskWorld();
    const target = await captain(w.id);

    await expect(
      a.caller.admin.players.deleteAccount({ playerId: target.playerId, confirmName: "nope" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const [intact] = await db.select().from(users).where(eq(users.id, target.uid));
    expect(intact!.email).toBe(`${target.uid}@example.com`);

    const result = await a.caller.admin.players.deleteAccount({
      playerId: target.playerId,
      confirmName: target.handle,
      reason: "player emailed support; cannot log in",
    });
    expect(result).toEqual({ deleted: true, scrubbed: true });
    expect(auth.deleted).toContain(target.uid);

    const [scrubbed] = await db.select().from(users).where(eq(users.id, target.uid));
    expect(scrubbed!.email).toBeNull();
    expect(scrubbed!.displayName).toBe("Deleted Captain");
    // Game history survives anonymized — the players row is an FK target.
    const [ghost] = await db.select().from(players).where(eq(players.id, target.playerId));
    expect(ghost!.handle).toBe(target.handle);
    expect(ghost!.leftAt).not.toBeNull();

    const row = await latestAudit("player.deleteAccount", target.uid);
    expect(row).toMatchObject({ actorUserId: a.uid, targetKind: "user" });
    expect(row!.after).toMatchObject({ scrubbed: true, handle: target.handle, galaxyId: w.id });

    // Idempotent: the handle still names the target, and a repeat is harmless.
    const again = await a.caller.admin.players.deleteAccount({ playerId: target.playerId, confirmName: target.handle });
    expect(again).toEqual({ deleted: true, scrubbed: true });
  });

  it("refuses to delete the operator's own account", async () => {
    const auth = authAdminStub();
    const a = await admin(auth);
    const w = await deskWorld();
    // The admin joins their own galaxy, then tries to delete themselves.
    const self = await callerFor(a.uid).player.joinSeason({ seasonId: w.id });
    await expect(
      a.caller.admin.players.deleteAccount({ playerId: self.player.id, confirmName: self.player.handle })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(auth.deleted).toHaveLength(0);
  });
});

describe("the log the desk reads", () => {
  it("roster last-activity tracks the NEWEST game_log row, not the oldest", async () => {
    const a = await admin();
    const w = await deskWorld();
    const target = await captain(w.id); // joining is itself a logged mutation

    const before = await a.caller.admin.players.roster({ galaxyId: w.id });
    const joinedAt = before.players[0]!.lastActiveAt;
    expect(joinedAt).not.toBeNull();

    const later = new Date(Date.now() + 60_000);
    await db.insert(gameLog).values({
      userId: target.uid,
      galaxyId: w.id,
      playerId: target.playerId,
      action: "nav.move",
      sectorNumber: 1,
      at: later,
    });
    const after = await a.caller.admin.players.roster({ galaxyId: w.id });
    expect(after.players[0]!.lastActiveAt).toBe(later.toISOString());
  });
});
