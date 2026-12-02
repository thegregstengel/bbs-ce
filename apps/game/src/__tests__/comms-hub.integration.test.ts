/**
 * Comms hub leg 2 (proposal v0.3 §7): read watermarks + unread counts,
 * feed retention (spec §4, finally wired), and feed delete → live removal.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  feedPins,
  galaxies,
  outboxEvents,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { FEED_ITEM_DELETED_LIVE_EVENT } from "@bbs/domain";
import { runFeedRetention } from "@bbs/jobs";
import { appRouter } from "../router.js";
import { eventBus, startEventBus, type LiveEvent } from "../live.js";
import { EVENTS_CHANNEL } from "@bbs/jobs";
import { sql as dsql } from "drizzle-orm";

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
  const id = `comms-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `comms-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cm ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000, xp: 250_000, level: 50 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function story(galaxyId: string, playerId: string | null, eventType = "PortCaptured", extra: Partial<typeof outboxEvents.$inferInsert> = {}) {
  const [row] = await db
    .insert(outboxEvents)
    .values({ galaxyId, playerId, eventType, payload: { t: eventType }, processedAt: new Date(), ...extra })
    .returning({ id: outboxEvents.id });
  return row!.id;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "comms-tests");
  await seedShipCatalog(db, "comms-tests");
});

describe("comms.unread + markRead", () => {
  it("galaxy counts only MY private-lane story rows; world events never badge", async () => {
    const w = await world();
    const me = await enroll(w.id);
    const other = await enroll(w.id);
    // Enrollment may have written private rows of its own — read the baseline first.
    const base = (await me.caller.comms.unread()).galaxy;

    await story(w.id, null); // public — never counts
    await story(w.id, other.playerId); // someone else's lane — never counts
    const mine1 = await story(w.id, me.playerId, "PlayerArrestedAtDock");
    const mine2 = await story(w.id, me.playerId, "ContrabandSeized");
    await story(w.id, me.playerId, "PlayerMoved"); // engine row, not a story type
    expect((await me.caller.comms.unread()).galaxy).toBe(base + 2);

    await me.caller.comms.markRead({ channel: "galaxy", lastSeenId: mine1 });
    expect((await me.caller.comms.unread()).galaxy).toBe(1);
    await me.caller.comms.markRead({ channel: "galaxy", lastSeenId: mine2 });
    expect((await me.caller.comms.unread()).galaxy).toBe(0);
    // Monotonic: a stale tab reporting an older id cannot un-read rows.
    const r = await me.caller.comms.markRead({ channel: "galaxy", lastSeenId: mine1 });
    expect(r.lastSeenId).toBe(mine2);
    expect((await me.caller.comms.unread()).galaxy).toBe(0);
  });

  it("corp counts crewmates' messages, not my own; no corp → 0", async () => {
    const w = await world();
    const leader = await enroll(w.id);
    const mate = await enroll(w.id);
    const loner = await enroll(w.id);
    expect((await loner.caller.comms.unread()).corp).toBe(0);

    const { corp } = await leader.caller.corps.create({ name: `Cm ${randomUUID().slice(0, 6)}` });
    await mate.caller.corps.join({ corpId: corp.id });
    const own = await leader.caller.corps.postMessage({ message: "leader speaking" });
    expect((await leader.caller.comms.unread()).corp).toBe(0);
    expect((await mate.caller.comms.unread()).corp).toBe(1);

    await mate.caller.comms.markRead({ channel: "corp", lastSeenId: own.id });
    expect((await mate.caller.comms.unread()).corp).toBe(0);
    expect((await loner.caller.comms.unread()).corp).toBe(0);
  });

  it("rejects an unknown channel at the edge", async () => {
    const w = await world();
    const me = await enroll(w.id);
    await expect(me.caller.comms.markRead({ channel: "whispers" as never, lastSeenId: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("feed retention (spec §4)", () => {
  it("prunes processed rows past 30 days; keeps exempt types, pins, fresh and unprocessed rows", async () => {
    const w = await world();
    const me = await enroll(w.id);
    const ancient = new Date(Date.now() - 40 * 24 * 3_600_000);
    const stale = { createdAt: ancient };

    const doomedEngine = await story(w.id, me.playerId, "PlayerMoved", stale);
    const doomedStory = await story(w.id, null, "PortCaptured", stale);
    const keptCritical = await story(w.id, me.playerId, "CombatResolved", stale);
    const keptSeason = await story(w.id, null, "SeasonAwardsGranted", stale);
    const keptAdmin = await story(w.id, null, "AdminAnnouncement", stale);
    const keptPinned = await story(w.id, null, "PlayerAnnouncement", stale);
    await db.insert(feedPins).values({ eventId: keptPinned, galaxyId: w.id, pinnedBy: "test" });
    const keptFresh = await story(w.id, null, "PortCaptured");
    const keptUnprocessed = await story(w.id, null, "PortCaptured", { ...stale, processedAt: null });

    const deleted = await runFeedRetention(db, w.id);
    expect(deleted).toBeGreaterThanOrEqual(2);

    const ids = [doomedEngine, doomedStory, keptCritical, keptSeason, keptAdmin, keptPinned, keptFresh, keptUnprocessed];
    const left = new Set((await db.select({ id: outboxEvents.id }).from(outboxEvents).where(inArray(outboxEvents.id, ids))).map((r) => r.id));
    expect(left.has(doomedEngine)).toBe(false);
    expect(left.has(doomedStory)).toBe(false);
    for (const kept of [keptCritical, keptSeason, keptAdmin, keptPinned, keptFresh, keptUnprocessed]) expect(left.has(kept)).toBe(true);
  });

  it("batches and honours the per-run cap", async () => {
    const w = await world();
    const ancient = new Date(Date.now() - 40 * 24 * 3_600_000);
    await db.insert(outboxEvents).values(
      Array.from({ length: 12 }, () => ({ galaxyId: w.id, playerId: null, eventType: "PlayerMoved", payload: {}, processedAt: new Date(), createdAt: ancient }))
    );
    // Batch 5, cap 5: the first run deletes exactly one batch and stops at
    // the cap; the second run (cap 100) drains the remaining 7.
    const first = await runFeedRetention(db, w.id, new Date(), { batch: 5, maxPerRun: 5 });
    expect(first).toBe(5);
    const second = await runFeedRetention(db, w.id, new Date(), { batch: 5, maxPerRun: 100 });
    expect(second).toBe(7);
    expect(first + second).toBe(12);
  });
});

describe("feed delete → live removal", () => {
  it("an admin delete lands as FeedItemDeleted on every connected client in the galaxy", async () => {
    const w = await world();
    const me = await enroll(w.id);
    const admin = await enroll(w.id);
    await db.insert(adminUsers).values({ userId: admin.uid, role: "owner", createdBy: "test" });
    const doomed = await story(w.id, null, "PortCaptured");

    const stop = startEventBus(DATABASE_URL);
    try {
      // Deterministic readiness (fixed sleeps race under a parallel run):
      // probe the channel until the LISTEN connection echoes the probe back
      // onto the bus, then wait for the subscriber generator to attach.
      const probeType = `Probe-${randomUUID()}`;
      let probed = false;
      const onProbe = (e: LiveEvent) => {
        if (e.eventType === probeType) probed = true;
      };
      eventBus.on("event", onProbe);
      const probe: LiveEvent = { id: 0, galaxyId: w.id, playerId: null, eventType: probeType, payload: null };
      for (let i = 0; i < 50 && !probed; i++) {
        await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(probe)})`);
        await new Promise((r) => setTimeout(r, 100));
      }
      eventBus.off("event", onProbe);
      expect(probed).toBe(true);
      // A tRPC subscription generator only RUNS once iteration starts: begin
      // consuming first, then wait for it to attach to the bus (its presence
      // writes take real time under a parallel test run), then delete.
      const stream = await me.caller.live.events();
      const received = (async () => {
        for await (const event of stream) {
          if (event.eventType === FEED_ITEM_DELETED_LIVE_EVENT) return event;
        }
        return null;
      })();
      for (let i = 0; i < 100 && eventBus.listenerCount("event") === 0; i++) await new Promise((r) => setTimeout(r, 100));
      expect(eventBus.listenerCount("event")).toBeGreaterThan(0);

      await admin.caller.admin.feed.delete({ eventId: doomed });
      const event = await Promise.race([
        received,
        new Promise((_, reject) => setTimeout(() => reject(new Error("no FeedItemDeleted within 10s")), 10_000)),
      ]);
      expect(event).toMatchObject({ eventType: FEED_ITEM_DELETED_LIVE_EVENT, private: false, payload: { eventIds: [doomed] } });
    } finally {
      await stop();
    }
  }, 30_000);
});
