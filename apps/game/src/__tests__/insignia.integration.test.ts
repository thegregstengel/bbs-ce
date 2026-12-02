/**
 * Season insignia — earn-only, season-scoped flex (2026-07-15). The whole
 * loop over real Postgres: gold-tier goal claims mint epithets exactly once,
 * named-NPC kills mint the unique Bane, hull-scrape survival scars, sector
 * naming spends the Cartographer's Mark behind its gates, the GM desk
 * grants/revokes under audit, and the render surfaces carry the decorated
 * fields.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  createDb,
  events,
  galaxies,
  npcs,
  outboxEvents,
  playerEventProgress,
  playerGoals,
  playerInsignia,
  players,
  ports,
  seasons,
  sectorLinks,
  sectors,
  ships,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_PROGRESSION_CONFIG } from "@bbs/domain";
import { claimEvent, grantInsignia } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";
import { settleNamedNpcKill } from "../repos/npc.js";
import { assertDockedForMutation } from "../repos/docking.js";
import { getMarketCatalog, getShipCatalog } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Galaxy + season + 2 linked sectors + a merchant_exchange starport in 0. */
async function createWorld() {
  const id = `insig-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 2, gridX: 2, gridY: 0, region: "middle" as const }, // unlinked = never visited
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const [port] = await db
    .insert(ports)
    .values({ galaxyId: id, sectorNumber: 0, name: "Exchange Prime", archetype: "merchant_exchange" })
    .returning();
  return { id, portId: port!.id };
}

async function enroll(galaxyId: string, prefix = "Cap") {
  const uid = `insig-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  const handle = `${prefix} ${randomUUID().replace(/-/g, "").slice(0, 6)}`;
  await caller.player.bootstrap({ displayName: handle });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id, handle: player.handle };
}

async function makeAdmin() {
  const uid = `insig-adm-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Adm ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller };
}

async function insigniaRows(playerId: string, key?: string) {
  return db
    .select()
    .from(playerInsignia)
    .where(key ? and(eq(playerInsignia.playerId, playerId), eq(playerInsignia.insigniaKey, key)) : eq(playerInsignia.playerId, playerId));
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "insig-tests");
  await seedShipCatalog(db, "insig-tests");
  await seedProgressionConfig(db, "insig-tests");
});

describe("goal gold tiers mint epithets", () => {
  it("duelist Gold mints Dread Captain exactly once; lower tiers mint nothing", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);

    // Bronze on the explorer goal: no insignia below Gold.
    await db.insert(playerGoals).values({ playerId: a.playerId, goalId: "wayfarer", progress: 60, tiersClaimed: [] });
    await a.caller.goals.claimTier({ goalId: "wayfarer", tier: "Bronze" });
    expect(await insigniaRows(a.playerId)).toHaveLength(0);

    // Gold on the fighter goal mints the epithet.
    await db.insert(playerGoals).values({ playerId: a.playerId, goalId: "duelist", progress: 100, tiersClaimed: [] });
    const claim = await a.caller.goals.claimTier({ goalId: "duelist", tier: "Gold" });
    expect(claim.insignia).toEqual({ key: "dread_captain", label: "Dread Captain", slot: "epithet" });
    const rows = await insigniaRows(a.playerId, "dread_captain");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.grantedBy).toBe("goal");

    // Idempotent: the re-claim rejects, and even a direct re-grant no-ops.
    await expect(a.caller.goals.claimTier({ goalId: "duelist", tier: "Gold" })).rejects.toMatchObject({ code: "CONFLICT" });
    const regrant = await grantInsignia(db, { galaxyId: w.id, playerId: a.playerId, key: "dread_captain", grantedBy: "goal" });
    expect(regrant.granted).toBe(false);
    expect(await insigniaRows(a.playerId, "dread_captain")).toHaveLength(1);
  });
});

describe("named-NPC kills mint the Bane", () => {
  it("settlement mints \"«Name»'s Bane\" once — repeats never double-mint", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: w.id,
        name: "Redmaw",
        npcType: "PIRATE",
        tier: 4,
        sectorNumber: 0,
        stats: { fighters: 50, shields: 50, torps: 0, basePower: 40, escape: 0 },
        bounty: 5_000,
        named: true,
        title: "the Red Terror",
      })
      .returning();
    const shipCatalog = await getShipCatalog(db, w.id);

    const settle = () =>
      db.transaction(async (tx) =>
        settleNamedNpcKill(tx, {
          npc: npc!,
          killer: { id: a.playerId, handle: a.handle, galaxyId: w.id },
          ship: null,
          shipCatalog,
        })
      );
    const first = await settle();
    expect(first.bounty).toBe(5_000);
    await settle(); // a re-fire (can't happen in play — the row stays dead) still can't double-mint

    const rows = await insigniaRows(a.playerId, `npc_bane:${npc!.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe("Redmaw's Bane");
    expect(rows[0]!.slot).toBe("shipPrefix");
    expect(rows[0]!.grantedBy).toBe("kill");
  });
});

describe("hull-scrape survival scars", () => {
  it("winning a fight while below 10% max hull mints Void-Scarred", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    // Starter scout: 40 max hull. 3 < 4 (10%) — and 200 fighters vs a husk.
    await db
      .update(ships)
      .set({ hull: 3, fighters: 200, shields: 15 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const [husk] = await db
      .insert(npcs)
      .values({
        galaxyId: w.id,
        name: "Derelict",
        npcType: "PIRATE",
        tier: 1,
        sectorNumber: 0,
        stats: { fighters: 0, shields: 0, torps: 0, basePower: 0, escape: 0 },
      })
      .returning();
    const [shipCatalog, market] = await Promise.all([getShipCatalog(db, w.id), getMarketCatalog(db, w.id)]);
    const outcome = await initiateCombat(db, {
      playerId: a.playerId,
      target: { kind: "npc", npcId: husk!.id },
      allowRetreat: false,
      shipCatalog,
      market,
      seed: 7, // deterministic under the stored seed
    });
    expect(outcome.attacker.destroyed).toBe(false);
    const rows = await insigniaRows(a.playerId, "void_scarred");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe("Void-Scarred");
  });
});

describe("sector naming (the map flex)", () => {
  it("hold + visited gates, profanity/length rejection, consumption, admin clear audited", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    const adm = await makeAdmin();

    // Visit sector 1 (naming requires YOUR chart, not hearsay).
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });

    // No mark, no name.
    await expect(a.caller.nav.nameSector({ sectorNumber: 1, name: "Gregs Folly" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // GM grants the mark (audited).
    const grant = await adm.caller.admin.insignia.grant({ playerId: a.playerId, key: "cartographers_mark" });
    expect(grant.granted).toBe(true);
    const [grantAudit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "insignia.grant"), eq(auditLog.targetId, a.playerId)));
    expect(grantAudit).toBeDefined();

    // Rejections are CLEAR: profanity, length, charset, unvisited sector.
    await expect(a.caller.nav.nameSector({ sectorNumber: 1, name: "Shit Nebula" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.caller.nav.nameSector({ sectorNumber: 1, name: "a".repeat(25) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.caller.nav.nameSector({ sectorNumber: 1, name: "no;semicolons" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.caller.nav.nameSector({ sectorNumber: 2, name: "Gregs Folly" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    // Rejections never consume the mark.
    const [markAfterRejects] = await insigniaRows(a.playerId, "cartographers_mark");
    expect(markAfterRejects!.spentAt).toBeNull();

    // The naming itself.
    const named = await a.caller.nav.nameSector({ sectorNumber: 1, name: "Vega's Folly" });
    expect(named).toEqual({ sectorNumber: 1, name: "Vega's Folly" });
    const [sectorRow] = await db.select().from(sectors).where(and(eq(sectors.galaxyId, w.id), eq(sectors.number, 1)));
    expect(sectorRow!.playerName).toBe("Vega's Folly");
    expect(sectorRow!.namedByPlayerId).toBe(a.playerId);
    // Consumed: spentAt set, second naming has no mark to spend.
    const [mark] = await insigniaRows(a.playerId, "cartographers_mark");
    expect(mark!.spentAt).not.toBeNull();
    await expect(a.caller.nav.nameSector({ sectorNumber: 1, name: "Other Name" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // Render surfaces: sector view + scan carry the name.
    const view = await a.caller.nav.sector();
    expect(view.sector.playerName).toBe("Vega's Folly");
    const scan = await a.caller.nav.scan({ radius: 1 });
    expect(scan.sectors.find((s) => s.number === 1)?.playerName).toBe("Vega's Folly");

    // A fresh mark cannot rename an already-named sector.
    await adm.caller.admin.insignia.revoke({ playerId: a.playerId, key: "cartographers_mark" });
    await adm.caller.admin.insignia.grant({ playerId: a.playerId, key: "cartographers_mark" });
    await expect(a.caller.nav.nameSector({ sectorNumber: 1, name: "Squatter Name" })).rejects.toMatchObject({ code: "CONFLICT" });

    // Console backstop: clearSectorName strips it, audited.
    await adm.caller.admin.sectors.clearSectorName({ galaxyId: w.id, sectorNumber: 1 });
    const [cleared] = await db.select().from(sectors).where(and(eq(sectors.galaxyId, w.id), eq(sectors.number, 1)));
    expect(cleared!.playerName).toBeNull();
    expect(cleared!.namedByPlayerId).toBeNull();
    const [clearAudit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "sector.clearName"), eq(auditLog.targetId, `${w.id}#1`)));
    expect(clearAudit).toBeDefined();
    expect((clearAudit!.before as { playerName?: string }).playerName).toBe("Vega's Folly");
    // Clearing an unnamed sector rejects.
    await expect(adm.caller.admin.sectors.clearSectorName({ galaxyId: w.id, sectorNumber: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });
});

describe("admin desk", () => {
  it("registry lists the seed set; grant/revoke are audited; earn-only keys validate", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    const adm = await makeAdmin();

    const registry = await adm.caller.admin.insignia.registry();
    expect(registry.map((d: { key: string }) => d.key)).toContain("corsair_sigil");

    // Unknown keys and label-less dynamic families reject clearly.
    await expect(adm.caller.admin.insignia.grant({ playerId: a.playerId, key: "golden_ticket" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(adm.caller.admin.insignia.grant({ playerId: a.playerId, key: "npc_bane" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    await adm.caller.admin.insignia.grant({ playerId: a.playerId, key: "corsair_sigil" });
    let list = await adm.caller.admin.insignia.list({ playerId: a.playerId });
    expect(list.map((r: { key: string }) => r.key)).toContain("corsair_sigil");

    await adm.caller.admin.insignia.revoke({ playerId: a.playerId, key: "corsair_sigil" });
    list = await adm.caller.admin.insignia.list({ playerId: a.playerId });
    expect(list).toHaveLength(0);
    const [revokeAudit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "insignia.revoke"), eq(auditLog.targetId, a.playerId)));
    expect(revokeAudit).toBeDefined();
    // Revoking what isn't held rejects.
    await expect(adm.caller.admin.insignia.revoke({ playerId: a.playerId, key: "corsair_sigil" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("render surfaces carry the decorated fields", () => {
  it("sector presence decorates epithet holders; publicProfile lists the season's insignia", async () => {
    const w = await createWorld();
    const viewer = await enroll(w.id, "Viewer");
    const flexer = await enroll(w.id, "Flexer");
    await grantInsignia(db, { galaxyId: w.id, playerId: flexer.playerId, key: "kessel_runner", grantedBy: "event" });

    const view = await viewer.caller.nav.sector();
    const row = view.sector.players.find((p) => p.id === flexer.playerId);
    expect(row).toBeDefined();
    expect(row!.epithet).toBe("the Kessel Runner");
    expect(row!.decoratedHandle).toBe(`${flexer.handle}, the Kessel Runner`);
    // The unadorned viewer reads plain from the flexer's side.
    const reverse = await flexer.caller.nav.sector();
    const viewerRow = reverse.sector.players.find((p) => p.id === viewer.playerId);
    expect(viewerRow!.epithet).toBeNull();
    expect(viewerRow!.decoratedHandle).toBe(viewer.handle);

    const profile = await viewer.caller.utilities.publicProfile({ playerId: flexer.playerId });
    expect(profile.insignia).toHaveLength(1);
    expect(profile.insignia[0]).toMatchObject({ key: "kessel_runner", slot: "epithet", label: "the Kessel Runner" });
  });

  it("honored_arrival posts ONE public fanfare per starport per 4h cycle", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    await grantInsignia(db, { galaxyId: w.id, playerId: a.playerId, key: "honored_arrival", grantedBy: "event" });
    await grantInsignia(db, { galaxyId: w.id, playerId: a.playerId, key: "kessel_runner", grantedBy: "event" });

    await assertDockedForMutation(db, { playerId: a.playerId, portId: w.portId });
    await assertDockedForMutation(db, { playerId: a.playerId, portId: w.portId }); // same cycle — throttled

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "HonoredArrival")));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.playerId).toBeNull(); // public
    expect(rows[0]!.payload).toMatchObject({
      handle: a.handle,
      epithet: "the Kessel Runner",
      portName: "Exchange Prime",
      sectorNumber: 0,
    });
  });

  it("a holder WITHOUT the fanfare insignia never posts", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    await assertDockedForMutation(db, { playerId: a.playerId, portId: w.portId });
    const rows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "HonoredArrival")));
    expect(rows).toHaveLength(0);
  });
});

describe("founder tier (vanguardian) — carried every season", () => {
  it("grant → honor roll; re-mints on the NEXT season join and after a reset; revoke strikes both", async () => {
    const { userAwards } = await import("@bbs/db");
    const { resetPlayerSeasonState } = await import("../repos/players.js");
    const wA = await createWorld();
    const a = await enroll(wA.id, "Founder");
    const adm = await makeAdmin();

    // The founder grants it through the ONE desk — season row + honor roll.
    const grant = await adm.caller.admin.insignia.grant({ playerId: a.playerId, key: "vanguardian" });
    expect(grant).toMatchObject({ granted: true, slot: "epithet", label: "Vanguardian", permanent: true });
    expect(await insigniaRows(a.playerId, "vanguardian")).toHaveLength(1);
    const roll = await db.select().from(userAwards).where(eq(userAwards.userId, a.uid));
    expect(roll.map((r: (typeof roll)[number]) => r.awardId)).toEqual(["vanguardian"]);

    // The profile flags it permanent (clients gild it); season peers don't get flagged.
    const profile = await a.caller.utilities.publicProfile({ playerId: a.playerId });
    expect(profile.insignia.find((i) => i.key === "vanguardian")).toMatchObject({ permanent: true });

    // An admin reset wipes the season — the honor roll re-mints in place.
    await resetPlayerSeasonState(db, { playerId: a.playerId });
    expect(await insigniaRows(a.playerId, "vanguardian")).toHaveLength(1);

    // Season B: leave, join fresh — the epithet walks in the door with them.
    await a.caller.season.leave();
    const wB = await createWorld();
    const { player: playerB } = await a.caller.player.joinSeason({ seasonId: wB.id });
    const rowsB = await insigniaRows(playerB.id, "vanguardian");
    expect(rowsB).toHaveLength(1);
    expect(rowsB[0]!.grantedBy).toBe("admin");
    // And it decorates the name line like any epithet — a peer reads it.
    const peer = await enroll(wB.id, "Peer");
    const peerView = await peer.caller.nav.sector();
    const founderRow = peerView.sector.players.find((p) => p.id === playerB.id);
    expect(founderRow!.epithet).toBe("Vanguardian");
    expect(founderRow!.decoratedHandle).toBe(`${playerB.handle}, Vanguardian`);

    // Revoke in the CURRENT season strikes the honor roll too…
    await adm.caller.admin.insignia.revoke({ playerId: playerB.id, key: "vanguardian" });
    expect(await insigniaRows(playerB.id, "vanguardian")).toHaveLength(0);
    expect(await db.select().from(userAwards).where(eq(userAwards.userId, a.uid))).toHaveLength(0);

    // …so season C mints nothing.
    await a.caller.season.leave();
    const wC = await createWorld();
    const { player: playerC } = await a.caller.player.joinSeason({ seasonId: wC.id });
    expect(await insigniaRows(playerC.id, "vanguardian")).toHaveLength(0);
  });

  it("ungranted captains join clean — no phantom mints", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    expect(await insigniaRows(a.playerId)).toHaveLength(0);
  });
});

describe("events desk rewards", () => {
  it("an insigniaKey reward grants at claim (idempotent with the claim itself)", async () => {
    const w = await createWorld();
    const a = await enroll(w.id);
    const eventId = `${w.id}__adhoc__charter-test`;
    await db.insert(events).values({
      id: eventId,
      galaxyId: w.id,
      cadence: "adhoc",
      status: "active",
      title: "Imperial Favor",
      description: "The charter awaits.",
      objectives: [{ id: "o1", actionType: "sector_visit", target: { kind: "any" }, count: 1, description: "go", required: true }],
      rewards: { credits: 1_000, xp: 50, turns: 0, insigniaKey: "imperial_charter" },
    });
    await db.insert(playerEventProgress).values({
      eventId,
      playerId: a.playerId,
      status: "completed",
      progress: { o1: 1 },
      completedAt: new Date(),
    });

    await claimEvent(db, { playerId: a.playerId, eventId, progression: DEFAULT_PROGRESSION_CONFIG });
    const rows = await insigniaRows(a.playerId, "imperial_charter");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.grantedBy).toBe("event");
    expect(rows[0]!.slot).toBe("postTitle");
    await expect(claimEvent(db, { playerId: a.playerId, eventId, progression: DEFAULT_PROGRESSION_CONFIG })).rejects.toMatchObject({
      code: "ALREADY_CLAIMED",
    });
  });
});
