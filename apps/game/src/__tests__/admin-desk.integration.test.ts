/**
 * The operator desk gaps closed in wave 2 (v1→v2 inventory #18/#20/#21/#22/#23):
 * bulk feed moderation with a dry run, pinned announcements, event extend +
 * delete, manual world triggers that RESPECT the boundary claim, and the
 * season pre-flight + export.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  createDb,
  events as eventsTable,
  feedPins,
  galaxies,
  galaxyTicks,
  moderationReports,
  outboxEvents,
  planets,
  players,
  playerEventProgress,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, MAX_PINNED_FEED_ITEMS, initialPortStock } from "@bbs/domain";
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

async function adminCaller() {
  const uid = `desk-adm-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Desk ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller };
}

/** A tiny but complete world: two sectors, a stocked port, a planet. */
async function deskWorld() {
  const id = `desk-${randomUUID().slice(0, 10)}`;
  await db.insert(galaxies).values({ id, name: `Desk ${id}`, status: "active", sectorCount: 2, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: `Desk ${id}`, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Desk Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "Deskworld", planetType: "terran" });
  return id;
}

async function enroll(galaxyId: string) {
  const uid = `desk-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

/** Post a public feed story straight onto the bus. */
async function post(galaxyId: string, eventType = "AdminAnnouncement", payload: Record<string, unknown> = { title: "t" }, at?: Date) {
  const [row] = await db
    .insert(outboxEvents)
    .values({ galaxyId, eventType, payload, ...(at ? { createdAt: at } : {}) })
    .returning({ id: outboxEvents.id });
  return row!.id;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "desk-tests");
  await seedShipCatalog(db, "desk-tests");
  await seedProgressionConfig(db, "desk-tests");
});

// ───────────────────────────── #20 bulk moderation ─────────────────────────

describe("feed.list filters + total (#20)", () => {
  it("filters by player, by type and by date window, and counts the WHOLE match set", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const { playerId } = await enroll(galaxyId);

    const old = new Date(Date.now() - 10 * 86_400_000);
    await post(galaxyId, "AdminAnnouncement", { title: "ancient" }, old);
    await post(galaxyId, "AdminAnnouncement", { title: "fresh" });
    await post(galaxyId, "VersionUpdate", { version: "9.9.9" });
    await db.insert(outboxEvents).values({ galaxyId, playerId, eventType: "CombatResolved", payload: { x: 1 } });

    const all = await caller.admin.feed.list({ galaxyId, limit: 100 });
    // PlayerJoined rides along from the enrolment, so assert on the filters.
    expect(all.total).toBe(all.rows.length);

    const byType = await caller.admin.feed.list({ galaxyId, eventType: "AdminAnnouncement", limit: 100 });
    expect(byType.total).toBe(2);

    const byPlayer = await caller.admin.feed.list({ galaxyId, playerId, limit: 100 });
    expect(byPlayer.total).toBe(1);
    expect(byPlayer.rows[0]!.eventType).toBe("CombatResolved");

    const recent = await caller.admin.feed.list({
      galaxyId,
      eventType: "AdminAnnouncement",
      from: new Date(Date.now() - 86_400_000).toISOString(),
      limit: 100,
    });
    expect(recent.total).toBe(1);
    expect((recent.rows[0]!.payload as { title: string }).title).toBe("fresh");

    const publicOnly = await caller.admin.feed.list({ galaxyId, publicOnly: true, limit: 100 });
    expect(publicOnly.rows.every((r: (typeof publicOnly.rows)[number]) => !r.private)).toBe(true);

    // beforeId is pagination, NOT a filter: the total must not shrink.
    const page2 = await caller.admin.feed.list({ galaxyId, beforeId: all.rows[0]!.id, limit: 100 });
    expect(page2.total).toBe(all.total);
    expect(page2.rows.length).toBe(all.rows.length - 1);
  });
});

describe("feed.deleteBulk (#20)", () => {
  it("dryRun counts exactly what the delete then removes, and never touches a row", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, galaxyId));
    for (let i = 0; i < 7; i++) await post(galaxyId, "AdminAnnouncement", { title: `spam ${i}` });
    const keeper = await post(galaxyId, "VersionUpdate", { version: "1.0.0" });

    const filter = { galaxyId, eventType: "AdminAnnouncement" };
    const dry = await caller.admin.feed.deleteBulk({ ...filter, dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, matchCount: 7, deleted: 0 });
    // Dry run wrote nothing.
    expect((await caller.admin.feed.list({ ...filter, limit: 100 })).total).toBe(7);

    const done = await caller.admin.feed.deleteBulk({ ...filter, dryRun: false, confirmGalaxyName: galaxy!.name });
    expect(done).toMatchObject({ dryRun: false, deleted: 7, capped: false });
    expect((await caller.admin.feed.list({ ...filter, limit: 100 })).total).toBe(0);
    // The filter was respected — the untargeted post survives.
    const [survivor] = await db.select().from(outboxEvents).where(eq(outboxEvents.id, keeper));
    expect(survivor).toBeTruthy();

    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "feed.deleteBulk"), eq(auditLog.targetId, galaxyId)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(audited).toBeTruthy();
    expect((audited!.after as { deleted: number }).deleted).toBe(7);
    expect((audited!.before as { filter: { eventType: string } }).filter.eventType).toBe("AdminAnnouncement");
  });

  it("refuses a real delete without the galaxy name, and a galaxy-wide wipe without confirmAll", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, galaxyId));
    await post(galaxyId);

    await expect(caller.admin.feed.deleteBulk({ galaxyId, dryRun: false, confirmGalaxyName: "nope" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(
      caller.admin.feed.deleteBulk({ galaxyId, dryRun: false, confirmGalaxyName: galaxy!.name })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await caller.admin.feed.list({ galaxyId, limit: 100 })).total).toBeGreaterThan(0);

    const wiped = await caller.admin.feed.deleteBulk({ galaxyId, dryRun: false, confirmGalaxyName: galaxy!.name, confirmAll: true });
    expect(wiped.deleted).toBeGreaterThan(0);
    expect((await caller.admin.feed.list({ galaxyId, limit: 100 })).total).toBe(0);
  });

  it("resolves pending reports against the posts it removes", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, galaxyId));
    const { playerId } = await enroll(galaxyId);
    const eventId = await post(galaxyId, "PlayerAnnouncement", { playerId, handle: "Loud", body: "buy gold" });
    await db.insert(moderationReports).values({
      galaxyId,
      kind: "player_announcement",
      outboxEventId: eventId,
      reporterPlayerId: playerId,
      reason: "spam",
      snapshot: { handle: "Loud", playerId, body: "buy gold" },
    });

    const done = await caller.admin.feed.deleteBulk({
      galaxyId,
      eventType: "PlayerAnnouncement",
      dryRun: false,
      confirmGalaxyName: galaxy!.name,
    });
    expect(done.reportsResolved).toBe(1);
    const [report] = await db.select().from(moderationReports).where(eq(moderationReports.outboxEventId, eventId));
    expect(report!.status).toBe("resolved");
  });
});

// ───────────────────────────── #23 pinned posts ────────────────────────────

describe("feed pins (#23)", () => {
  it("caps at MAX_PINNED_FEED_ITEMS per galaxy; unpinning frees a slot", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const ids: number[] = [];
    for (let i = 0; i < MAX_PINNED_FEED_ITEMS + 1; i++) ids.push(await post(galaxyId, "AdminAnnouncement", { title: `pin ${i}` }));

    for (const id of ids.slice(0, MAX_PINNED_FEED_ITEMS)) {
      expect(await caller.admin.feed.pin({ eventId: id })).toMatchObject({ pinned: true });
    }
    await expect(caller.admin.feed.pin({ eventId: ids[MAX_PINNED_FEED_ITEMS]! })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    const board = await caller.admin.feed.pins({ galaxyId });
    expect(board.pins).toHaveLength(MAX_PINNED_FEED_ITEMS);
    expect(board.max).toBe(MAX_PINNED_FEED_ITEMS);

    await caller.admin.feed.unpin({ eventId: ids[0]! });
    expect(await caller.admin.feed.pin({ eventId: ids[MAX_PINNED_FEED_ITEMS]! })).toMatchObject({ pinned: true });
    expect((await caller.admin.feed.pins({ galaxyId })).pins).toHaveLength(MAX_PINNED_FEED_ITEMS);

    // Re-pinning something already pinned is a no-op, not a cap consumer.
    const again = await caller.admin.feed.pin({ eventId: ids[1]! });
    expect(again.alreadyPinned).toBe(true);
  });

  it("refuses private rows and non-feed engine events", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const { playerId } = await enroll(galaxyId);
    const [priv] = await db
      .insert(outboxEvents)
      .values({ galaxyId, playerId, eventType: "CombatResolved", payload: {} })
      .returning({ id: outboxEvents.id });
    const noise = await post(galaxyId, "PlayerMoved", { from: 0, to: 1 });

    await expect(caller.admin.feed.pin({ eventId: priv!.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(caller.admin.feed.pin({ eventId: noise })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("screens.feed floats pinned posts to the top even when they fell out of the window", async () => {
    const { caller: admin } = await adminCaller();
    const galaxyId = await deskWorld();
    const player = await enroll(galaxyId);

    const oldest = await post(galaxyId, "AdminAnnouncement", { title: "read me" });
    for (let i = 0; i < 12; i++) await post(galaxyId, "AdminAnnouncement", { title: `noise ${i}` });
    await admin.admin.feed.pin({ eventId: oldest, note: "keep up" });

    // A window far too small to reach the oldest row on its own.
    const feed = await player.caller.screens.feed({ limit: 3 });
    expect(feed.events[0]!.id).toBe(oldest);
    expect(feed.events[0]!.pinned).toBe(true);
    expect(feed.events.filter((e) => e.id === oldest)).toHaveLength(1); // no duplicate
    expect(feed.events.slice(1).every((e) => !e.pinned)).toBe(true);
  });

  it("deleting a post unpins it (FK cascade) — a pin can never dangle", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, galaxyId));
    const eventId = await post(galaxyId, "AdminAnnouncement", { title: "doomed" });
    await caller.admin.feed.pin({ eventId });

    await caller.admin.feed.deleteBulk({ galaxyId, eventType: "AdminAnnouncement", dryRun: false, confirmGalaxyName: galaxy!.name });
    expect(await db.select().from(feedPins).where(eq(feedPins.eventId, eventId))).toHaveLength(0);
    expect((await caller.admin.feed.pins({ galaxyId })).pins).toHaveLength(0);
  });
});

// ───────────────────────────── #22 event desk ──────────────────────────────

describe("events.extend + events.delete (#22)", () => {
  async function spinUp(caller: ReturnType<typeof callerFor>, galaxyId: string) {
    const templates = await caller.admin.events.templates();
    const template = templates.adhoc[0]!;
    const { eventId } = await caller.admin.events.spinUp({ galaxyId, cadence: "adhoc", templateKey: template.key, durationHours: 2 });
    return eventId;
  }

  it("extends a live event without disturbing enrolment", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const eventId = await spinUp(caller, galaxyId);
    const [before] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));

    const result = await caller.admin.events.extend({ eventId, hours: 24 });
    expect(result.reactivated).toBe(false);
    expect(result.status).toBe("active");
    const [after] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
    const addedHours = (after!.endAt!.getTime() - before!.endAt!.getTime()) / 3600_000;
    expect(Math.round(addedHours)).toBe(24);

    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "events.extend"), eq(auditLog.targetId, eventId)))
      .limit(1);
    expect(audited).toBeTruthy();
  });

  it("brings an ENDED event back — the whole point (progress is still there)", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const eventId = await spinUp(caller, galaxyId);
    await caller.admin.events.end({ eventId });
    expect((await db.select().from(eventsTable).where(eq(eventsTable.id, eventId)))[0]!.status).toBe("ended");

    const result = await caller.admin.events.extend({ eventId, hours: 6 });
    expect(result).toMatchObject({ status: "active", reactivated: true });
    const [row] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
    expect(row!.status).toBe("active");
    // Hours ride from NOW, not from the lapsed end — the window must be live.
    expect(row!.endAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("delete needs the title typed, then takes the event and its progress rows", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    const player = await enroll(galaxyId);
    const eventId = await spinUp(caller, galaxyId);
    const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
    await db.insert(playerEventProgress).values({ eventId, playerId: player.playerId, status: "active", progress: {} });

    await expect(caller.admin.events.delete({ eventId, confirmName: "not the title" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await db.select().from(eventsTable).where(eq(eventsTable.id, eventId))).toHaveLength(1);

    const done = await caller.admin.events.delete({ eventId, confirmName: event!.title });
    expect(done).toMatchObject({ deleted: true, progressRowsDeleted: 1 });
    expect(await db.select().from(eventsTable).where(eq(eventsTable.id, eventId))).toHaveLength(0);
    expect(await db.select().from(playerEventProgress).where(eq(playerEventProgress.eventId, eventId))).toHaveLength(0);
  });
});

// ───────────────────────────── #18 manual triggers ─────────────────────────

describe("ops.runTick (#18)", () => {
  it("ticks once per boundary and reports 'already claimed' instead of double-applying", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();

    const first = await caller.admin.ops.runTick({ galaxyId });
    expect(first).toMatchObject({ ticked: 1, alreadyClaimed: 0 });

    const second = await caller.admin.ops.runTick({ galaxyId });
    expect(second).toMatchObject({ ticked: 0, alreadyClaimed: 1 });

    // Exactly one cycle claim exists for this galaxy — no override path.
    const claims = await db.select().from(galaxyTicks).where(and(eq(galaxyTicks.galaxyId, galaxyId), eq(galaxyTicks.kind, "cycle")));
    expect(claims).toHaveLength(1);

    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "ops.runTick"), eq(auditLog.targetId, galaxyId)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(audited).toBeTruthy();
    expect((audited!.after as { alreadyClaimed: number }).alreadyClaimed).toBe(1);
  });

  it("refuses a galaxy that is not active", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    await db.update(galaxies).set({ status: "archived" }).where(eq(galaxies.id, galaxyId));
    await expect(caller.admin.ops.runTick({ galaxyId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(caller.admin.ops.runTick({ galaxyId: "no-such-galaxy" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("ops.reseedDailyEvents (#18)", () => {
  it("fills the slate, then re-runs to zero without disturbing anything", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();

    const first = await caller.admin.ops.reseedDailyEvents({ galaxyId });
    expect(first.created).toBeGreaterThan(0);
    const second = await caller.admin.ops.reseedDailyEvents({ galaxyId });
    expect(second.created).toBe(0);

    const daily = await db.select().from(eventsTable).where(and(eq(eventsTable.galaxyId, galaxyId), eq(eventsTable.cadence, "daily")));
    expect(daily.length).toBe(first.created);

    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "ops.reseedDailyEvents"), eq(auditLog.targetId, galaxyId)))
      .limit(1);
    expect(audited).toBeTruthy();
  });
});

// ───────────────────────────── #21 season safety ───────────────────────────

describe("seasons.dryRunEnd (#21)", () => {
  it("reports the blast radius and clears an active season to proceed", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    await enroll(galaxyId);
    await enroll(galaxyId);

    const report = await caller.admin.seasons.dryRunEnd({ galaxyId });
    expect(report.canProceed).toBe(true);
    expect(report.currentStatus).toBe("active");
    expect(report.impact.activePlayers).toBe(2);
    expect(report.impact.feedEvents).toBeGreaterThan(0); // the two PlayerJoined stories
    expect(report.checks.some((c) => c.name === "season status" && c.status === "pass")).toBe(true);
    // Reads only: nothing about the season moved.
    const [season] = await db.select().from(seasons).where(eq(seasons.id, galaxyId));
    expect(season!.status).toBe("active");
  });

  it("says NO once the season is already ended", async () => {
    const { caller } = await adminCaller();
    const galaxyId = await deskWorld();
    await db.update(seasons).set({ status: "ended" }).where(eq(seasons.id, galaxyId));

    const report = await caller.admin.seasons.dryRunEnd({ seasonId: galaxyId });
    expect(report.canProceed).toBe(false);
    expect(report.checks.some((c) => c.status === "fail")).toBe(true);
  });
});

describe("seasons.export (#21)", () => {
  it("returns season meta + every captain's numbers, and audits the pull", async () => {
    const { caller, uid } = await adminCaller();
    const galaxyId = await deskWorld();
    const a = await enroll(galaxyId);
    await db.update(players).set({ xp: 4242, credits: 999, stats: { kills: 3 } }).where(eq(players.id, a.playerId));

    const dump = await caller.admin.seasons.export({ seasonId: galaxyId });
    expect(dump.season.id).toBe(galaxyId);
    expect(dump.summary).toBeNull(); // no ceremony yet
    expect(dump.totals.players).toBe(1);
    expect(dump.totals.activePlayers).toBe(1);
    const row = dump.players.find((p: (typeof dump.players)[number]) => p.playerId === a.playerId)!;
    expect(row.xp).toBe(4242);
    expect((row.stats as { kills: number }).kills).toBe(3);
    expect(dump.totals.xp).toBe(4242);

    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "season.export"), eq(auditLog.targetId, galaxyId)))
      .limit(1);
    expect(audited).toBeTruthy();
    expect(audited!.actorUserId).toBe(uid);
  });
});

// ───────────────────────────── the gate ────────────────────────────────────

describe("the admin gate covers every new surface", () => {
  it("a non-admin is FORBIDDEN everywhere", async () => {
    const uid = `desk-nob-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `Nob ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await expect(caller.admin.feed.deleteBulk({ galaxyId: "x", dryRun: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.feed.pin({ eventId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.feed.unpin({ eventId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.feed.pins({ galaxyId: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.events.extend({ eventId: "x", hours: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.events.delete({ eventId: "x", confirmName: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.ops.runTick({ galaxyId: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.ops.reseedDailyEvents({ galaxyId: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.seasons.dryRunEnd({ galaxyId: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.seasons.export({ seasonId: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
