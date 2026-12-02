/**
 * Player feed announcements — the paid, gated, moderated town crier, over
 * real Postgres.
 *
 * The point of the design is that an announcement is NOT a new substrate: it
 * is an `outbox_events` row on the public galaxy lane, so it reaches other
 * players through the feed hydrate that already existed, and `admin.feed.*`
 * already knows how to see it. These tests prove exactly that — plus that
 * every one of the four costs (credits, cycle, level, language) actually
 * refuses, and refuses with its own reason.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  adminUsers,
  auditLog,
  createDb,
  galaxies,
  moderationReports,
  outboxEvents,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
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

async function announceWorld() {
  const id = `ann-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

/** A captain well over the gate with money to burn, unless told otherwise. */
async function enroll(galaxyId: string, over: { credits?: number; bankCredits?: number; xp?: number } = {}) {
  const uid = `ann-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `An ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ credits: over.credits ?? 500_000, bankCredits: over.bankCredits ?? 0, xp: over.xp ?? 250_000 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function admin() {
  const uid = `ann-adm-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ad ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ann-tests");
  await seedShipCatalog(db, "ann-tests");
});

/**
 * Posting RETIRED 2026-09-30 (comms-hub v0.3 leg 4 — free Galaxy posts,
 * `galaxy-posts.integration.test.ts`). The report/delete path stays for the
 * PlayerAnnouncement rows still inside feed retention, so the moderation
 * tests seed one directly.
 */
async function seedAnnouncement(galaxyId: string, author: { playerId: string }, body: string) {
  const [row] = await db
    .insert(outboxEvents)
    .values({ galaxyId, playerId: null, eventType: "PlayerAnnouncement", payload: { playerId: author.playerId, handle: "Author", body }, processedAt: new Date() })
    .returning({ id: outboxEvents.id });
  return { eventId: row!.id };
}

describe("moderation", () => {
  it("reports stack per POST and surface to the console with the author and the count", async () => {
    const w = await announceWorld();
    const author = await enroll(w.id);
    const r1 = await enroll(w.id);
    const r2 = await enroll(w.id);
    const posted = await seedAnnouncement(w.id, author, "an objectionable opinion");

    const first = await r1.caller.feed.reportAnnouncement({ eventId: posted.eventId, reason: "harassment" });
    expect(first.reportCount).toBe(1);
    const second = await r2.caller.feed.reportAnnouncement({ eventId: posted.eventId, reason: "harassment too" });
    expect(second.reportCount).toBe(2);

    // The same reporter cannot inflate the count.
    await expect(
      r1.caller.feed.reportAnnouncement({ eventId: posted.eventId, reason: "again" })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Nor can the author report themselves out of the queue.
    await expect(
      author.caller.feed.reportAnnouncement({ eventId: posted.eventId, reason: "self" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const { caller: adm } = await admin();
    const queue = await adm.admin.feed.reportedAnnouncements({ status: "pending", galaxyId: w.id });
    const row = queue.find((q: { eventId: number }) => q.eventId === posted.eventId);
    expect(row).toMatchObject({
      reportCount: 2,
      authorPlayerId: author.playerId,
      body: "an objectionable opinion",
      stillPosted: true,
    });
    expect(row!.reasons.map((x: { reason: string }) => x.reason)).toEqual(
      expect.arrayContaining(["harassment", "harassment too"])
    );
  });

  it("admin delete pulls the post from every feed, resolves the reports, and audits the body", async () => {
    const w = await announceWorld();
    const author = await enroll(w.id);
    const reader = await enroll(w.id);
    const posted = await seedAnnouncement(w.id, author, "delete me please");
    await reader.caller.feed.reportAnnouncement({ eventId: posted.eventId, reason: "spam" });

    const { uid, caller: adm } = await admin();
    const result = await adm.admin.feed.deleteAnnouncement({ eventId: posted.eventId, reason: "off-topic spam" });
    expect(result).toMatchObject({ deleted: true, reportsResolved: 1 });

    // Gone from the feed.
    const { events } = await reader.caller.screens.feed({ limit: 50 });
    expect(events.find((e: { id: number }) => e.id === posted.eventId)).toBeUndefined();

    // The case survives the post: the snapshot still names the author.
    const [report] = await db
      .select()
      .from(moderationReports)
      .where(eq(moderationReports.outboxEventId, posted.eventId));
    expect(report!.status).toBe("resolved");
    expect(report!.snapshot).toMatchObject({ playerId: author.playerId, body: "delete me please" });

    // Every admin mutation writes audit_log — with the body preserved.
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "feed.announcement.delete"), eq(auditLog.targetId, String(posted.eventId))))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(entry).toBeTruthy();
    expect(entry!.actorUserId).toBe(uid);
    expect(entry!.before).toMatchObject({ authorPlayerId: author.playerId, body: "delete me please" });
    expect(entry!.after).toMatchObject({ reason: "off-topic spam", reportsResolved: 1 });
  });

  it("admin can delete any announcement, reported or not (the generic feed.delete path)", async () => {
    const w = await announceWorld();
    const author = await enroll(w.id);
    const posted = await seedAnnouncement(w.id, author, "unreported but unwanted");
    const { caller: adm } = await admin();
    await expect(adm.admin.feed.delete({ eventId: posted.eventId })).resolves.toMatchObject({ ok: true });
    const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.id, posted.eventId));
    expect(rows).toHaveLength(0);
  });

  it("reporting a nonexistent or cross-galaxy post is a NOT_FOUND, not a leak", async () => {
    const wa = await announceWorld();
    const wb = await announceWorld();
    const author = await enroll(wa.id);
    const outsider = await enroll(wb.id);
    const posted = await seedAnnouncement(wa.id, author, "galaxy A business");
    await expect(
      outsider.caller.feed.reportAnnouncement({ eventId: posted.eventId, reason: "nosy" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
