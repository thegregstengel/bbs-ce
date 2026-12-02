/**
 * Conflict integrity — three holes a staging playtest drove a truck through.
 *
 * 1. Immunity was ONE-WAY. A 4,000-credit defense contract bought two hours
 *    during which you could not be touched but could still mine, limpet,
 *    siege, raid and rob. The same exploit was patched on `fleet.strike` on
 *    2026-08-04; six more surfaces still had it because the check was
 *    per-caller, i.e. opt-in.
 * 2. Mine kills were OFF THE BOOKS — no kill, no death, no public story, and
 *    the payload never named the layer, so a captain could lose a hull and
 *    have no way to learn who killed them.
 * 3. `diplomacy.*` never checked the sector, so a pending encounter could be
 *    resolved from anywhere — verified robbing a merchant 105 sectors away.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  npcs,
  outboxEvents,
  pendingCombat,
  planets,
  players,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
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

async function world() {
  const id = `ci-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id, name: id, status: "active", sectorCount: 3, seed: "s",
    config: { combat: { npcEncounterRate: 0 } }, pvpEnabled: true,
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 5, gridX: 1, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 9, gridX: 2, gridY: 0, region: "middle" as const },
  ]);
  return id;
}

async function enroll(galaxyId: string, sectorNumber = 5) {
  const uid = `ci-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ci ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 5_000_000, sectorNumber, alignment: -600 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Put the player under immunity without buying a contract. */
async function makeImmune(playerId: string, minutes = 60) {
  await db
    .update(players)
    .set({ pvpImmuneUntil: new Date(Date.now() + minutes * 60_000) })
    .where(eq(players.id, playerId));
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ci-tests");
  await seedShipCatalog(db, "ci-tests");
  await seedOrdnanceCatalog(db, "ci-tests");
});

describe("immunity cuts both ways", () => {
  it("an immune captain cannot deploy ordnance", async () => {
    const g = await world();
    const a = await enroll(g);
    await db.update(players).set({ inventory: { proximity_mine: 50 } }).where(eq(players.id, a.playerId));
    await makeImmune(a.playerId);

    await expect(
      a.caller.ordnance.deploy({ kind: "mines", quantity: 10 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Nothing was laid.
    const laid = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, a.playerId));
    expect(laid).toHaveLength(0);
  });

  it("the same captain CAN deploy once immunity lapses — the gate is the shield, not a ban", async () => {
    const g = await world();
    const a = await enroll(g);
    await db.update(players).set({ inventory: { proximity_mine: 50 } }).where(eq(players.id, a.playerId));
    await makeImmune(a.playerId, -5); // already expired

    const res = await a.caller.ordnance.deploy({ kind: "mines", quantity: 5 });
    expect(res.deployed).toBe(5);
  });

  it("an immune captain cannot resolve a pending encounter hostilely", async () => {
    const g = await world();
    const a = await enroll(g);
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: g, sectorNumber: 5, npcType: "TRADER", name: "Test Hauler",
        tier: 1, alive: true, stats: { fighters: 1, shields: 1, torps: 0 },
      })
      .returning();
    await db.insert(pendingCombat).values({
      playerId: a.playerId, npcId: npc!.id, seed: 12345, expiresAt: new Date(Date.now() + 600_000),
    });
    await makeImmune(a.playerId);

    await expect(a.caller.diplomacy.rob()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("a pending encounter is only actionable where it happened", () => {
  it("refuses once the captain has walked away", async () => {
    const g = await world();
    const a = await enroll(g, 5);
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: g, sectorNumber: 5, npcType: "TRADER", name: "Merchant Shuttle",
        tier: 1, alive: true, stats: { fighters: 1, shields: 1, torps: 0 },
      })
      .returning();
    await db.insert(pendingCombat).values({
      playerId: a.playerId, npcId: npc!.id, seed: 12345, expiresAt: new Date(Date.now() + 600_000),
    });

    // Walk to another sector — the pending row survives by design.
    await db.update(players).set({ sectorNumber: 9 }).where(eq(players.id, a.playerId));

    await expect(a.caller.diplomacy.rob()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // And the NPC is untouched — it was not robbed from three sectors away.
    const [after] = await db.select().from(npcs).where(eq(npcs.id, npc!.id));
    expect(after!.alive).toBe(true);
  });
});

describe("a minefield kill is on the books", () => {
  it("names the layer, credits the kill, books the death, and tells the galaxy", async () => {
    const g = await world();
    const layer = await enroll(g, 9);
    const victim = await enroll(g, 5);

    // Layer's field sits in sector 9; the victim walks in on a dying hull.
    await db.insert(deployables).values({
      galaxyId: g, sectorNumber: 9, ownerPlayerId: layer.playerId, kind: "mines", quantity: 60,
    });
    await db
      .update(ships)
      .set({ shields: 0, hull: 1 })
      .where(and(eq(ships.playerId, victim.playerId), eq(ships.active, true)));
    // Drive the real entry-trigger path with a deterministic rng that always
    // trips a mine, so this asserts the production code and not a stub.
    const { applyEntryTriggers } = await import("../repos/ordnance.js");
    const { getOrdnanceCatalog } = await import("../repos/config.js");
    const catalog = await getOrdnanceCatalog(db, g);
    const [vPlayer] = await db.select().from(players).where(eq(players.id, victim.playerId));
    await db.transaction(async (tx) => {
      await applyEntryTriggers(tx as never, {
        player: { ...vPlayer!, sectorNumber: 9 },
        catalog,
        rng: () => 0,
        now: new Date(),
      } as never);
    });

    const [layerRow] = await db.select().from(players).where(eq(players.id, layer.playerId));
    const [victimRow] = await db.select().from(players).where(eq(players.id, victim.playerId));
    expect((layerRow!.stats as Record<string, number>).kills).toBe(1);
    expect((victimRow!.stats as Record<string, number>).deaths).toBe(1);

    // The victim's private receipt names who laid it.
    const priv = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, victim.playerId), eq(outboxEvents.eventType, "OrdnanceTriggered")));
    expect(priv.length).toBeGreaterThan(0);
    const payload = priv[priv.length - 1]!.payload as Record<string, unknown>;
    expect(payload.ownerPlayerId).toBe(layer.playerId);
    expect(payload.ownerHandle).toBeTruthy();
    expect(payload.shipDestroyed).toBe(true);

    // And the galaxy hears about it — public lane, no corpId.
    const pub = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "ShipMined")));
    expect(pub).toHaveLength(1);
    expect(pub[0]!.playerId).toBeNull();
    expect((pub[0]!.payload as Record<string, unknown>).corpId).toBeUndefined();
  });
});

describe("the captain who laid the field is told about it", () => {
  it("sends the layer a private report naming the victim and what is left", async () => {
    const g = await world();
    const layer = await enroll(g, 9);
    const victim = await enroll(g, 5);
    await db.insert(deployables).values({
      galaxyId: g, sectorNumber: 9, ownerPlayerId: layer.playerId, kind: "mines", quantity: 60,
    });
    await db
      .update(ships)
      .set({ shields: 0, hull: 1 })
      .where(and(eq(ships.playerId, victim.playerId), eq(ships.active, true)));

    const { applyEntryTriggers } = await import("../repos/ordnance.js");
    const { getOrdnanceCatalog } = await import("../repos/config.js");
    const catalog = await getOrdnanceCatalog(db, g);
    const [vPlayer] = await db.select().from(players).where(eq(players.id, victim.playerId));
    await db.transaction(async (tx) => {
      await applyEntryTriggers(tx as never, {
        player: { ...vPlayer!, sectorNumber: 9 }, catalog, rng: () => 0, now: new Date(),
      } as never);
    });

    // PRIVATE to the layer — mines were the only kill path that told the
    // killer nothing, unlike combat which receipts both participants.
    const rows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, layer.playerId), eq(outboxEvents.eventType, "OrdnanceFieldReport")));
    expect(rows).toHaveLength(1);
    const payload = rows[0]!.payload as Record<string, unknown>;
    expect(payload.victimHandle).toBeTruthy();
    expect(payload.shipDestroyed).toBe(true);
    expect(payload.sectorNumber).toBe(9);
    // A field is spent as it fires; the owner could not learn that without
    // flying back to scan.
    expect(typeof payload.minesRemaining).toBe("number");
    expect(payload.minesRemaining as number).toBeLessThan(60);
  });

  it("fans the same field report to corp mates who did not plant (#614)", async () => {
    const g = await world();
    const layer = await enroll(g, 9);
    const mate = await enroll(g, 5);
    const victim = await enroll(g, 5);
    const { corp } = await layer.caller.corps.create({ name: `Mine ${randomUUID().slice(0, 4)}` });
    await mate.caller.corps.join({ corpId: corp.id });
    await db.insert(deployables).values({
      galaxyId: g, sectorNumber: 9, ownerPlayerId: layer.playerId, kind: "mines", quantity: 60,
    });
    await db
      .update(ships)
      .set({ shields: 0, hull: 1 })
      .where(and(eq(ships.playerId, victim.playerId), eq(ships.active, true)));

    const { applyEntryTriggers } = await import("../repos/ordnance.js");
    const { getOrdnanceCatalog } = await import("../repos/config.js");
    const catalog = await getOrdnanceCatalog(db, g);
    const [vPlayer] = await db.select().from(players).where(eq(players.id, victim.playerId));
    const [layerRow] = await db.select().from(players).where(eq(players.id, layer.playerId));
    await db.transaction(async (tx) => {
      await applyEntryTriggers(tx as never, {
        player: { ...vPlayer!, sectorNumber: 9 }, catalog, rng: () => 0, now: new Date(),
      } as never);
    });

    const mateRows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, mate.playerId), eq(outboxEvents.eventType, "OrdnanceFieldReport")));
    expect(mateRows).toHaveLength(1);
    expect(mateRows[0]!.payload).toMatchObject({
      role: "corp",
      ownerPlayerId: layer.playerId,
      ownerHandle: layerRow!.handle,
      shipDestroyed: true,
      sectorNumber: 9,
    });
    expect(mateRows[0]!.payload).not.toHaveProperty("corpId");
  });
});

describe("the sector counts agree with the sector list", () => {
  it("does not count captains the Nav tab refuses to show", async () => {
    // Reported: "My sector scan (9 players) and StarNav indicate players in
    // sector 0, yet I cannot see them from the regular nav tab."
    //
    // Both counts tallied bare ENROLLMENTS — every player row in the sector,
    // including the viewer, captains with no active ship, landed ones, and
    // cloaked ones. The Nav tab lists only what you can actually see and
    // engage. Sector 0 is where everyone spawns and respawns, so that is
    // where the gap was widest.
    const g = await world();
    // The scanner walks sector_links, so the sweep needs a fabric to walk.
    await db.insert(sectorLinks).values([
      { galaxyId: g, fromSector: 5, toSector: 0 },
      { galaxyId: g, fromSector: 0, toSector: 5 },
      { galaxyId: g, fromSector: 5, toSector: 9 },
      { galaxyId: g, fromSector: 9, toSector: 5 },
    ]);
    const viewer = await enroll(g, 5);
    const visible = await enroll(g, 5);
    const landed = await enroll(g, 5);
    const cloaked = await enroll(g, 5);
    // A StarNav drive, or the sweep returns nothing at all (range 0).
    await db
      .update(ships)
      .set({ upgrades: { starNav: { installed: true, level: 2 } } })
      .where(and(eq(ships.playerId, viewer.playerId), eq(ships.active, true)));

    // Landed hulls hide from view (v1 #1006).
    const [planet] = await db
      .insert(planets)
      .values({ galaxyId: g, sectorNumber: 5, name: "Hideaway", planetType: "terran" })
      .returning();
    await db
      .update(ships)
      .set({ landedOnPlanet: planet!.id })
      .where(and(eq(ships.playerId, landed.playerId), eq(ships.active, true)));

    // Cloaks hide below StarNav 4 — and must not leak through a COUNT either.
    await db
      .update(players)
      .set({ cloakedUntil: new Date(Date.now() + 3_600_000) })
      .where(eq(players.id, cloaked.playerId));

    const { sector } = await viewer.caller.nav.sector();
    const listed = sector.players.length;
    expect(listed).toBe(1); // only the plainly visible captain
    expect(sector.players[0]!.id).toBe(visible.playerId);

    const scanner = await viewer.caller.nav.scanner();
    const here = scanner.sectors.find((s) => s.number === 5);
    // THE property: the number matches the list. It used to read 4 — three
    // hidden captains plus the viewer counting themselves.
    expect(here?.playerCount).toBe(listed);
  });
});
