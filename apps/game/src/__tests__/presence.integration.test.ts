/** Sector presence (meta-social spec §2) — presence = connected, visibility mirrors view rules. */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  players,
  presenceSessions,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { runPresenceSweep } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { emitLiveEvent, eventBus, startEventBus, type PresenceDelta } from "../live.js";
import { presenceRefCount } from "../routers/live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function presenceWorld() {
  const id = `prs-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `prs-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pr ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

/** Open a live stream far enough that the presence row exists; return a closer. */
async function connect(caller: ReturnType<typeof callerFor>, galaxyId: string): Promise<() => Promise<void>> {
  const stream = await caller.live.events();
  const iterator = stream[Symbol.asyncIterator]();
  // Drive the generator to its first await (arming presence) without an event.
  const first = iterator.next();
  await new Promise((r) => setTimeout(r, 150));
  return async () => {
    // return() queues behind the pending next() — release it with a synthetic
    // event so the generator yields, then wind down through its finally. The
    // type must be curated (live.events filters to RECAP_EVENT_TYPES) or the
    // generator skips it without yielding and the wind-down hangs.
    emitLiveEvent({ id: 999_999, galaxyId, playerId: null, eventType: "AdminAnnouncement" });
    await first.catch(() => {});
    await iterator.return?.(undefined);
  };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "prs-tests");
  await seedShipCatalog(db, "prs-tests");
});

describe("sector presence (§2)", () => {
  it("presence = connected: the row lives with the stream; disconnect removes you", async () => {
    const w = await presenceWorld();
    const viewer = await enroll(w.id);
    const other = await enroll(w.id);

    // Not connected → absent even though the ship is in-sector.
    let view = await viewer.caller.live.presence();
    expect(view.players).toEqual([]);

    const close = await connect(other.caller, w.id);
    const [row] = await db.select().from(presenceSessions).where(eq(presenceSessions.playerId, other.playerId));
    expect(row).toBeTruthy();
    view = await viewer.caller.live.presence();
    // Season insignia decorate the presence row (null/bare for the unadorned).
    expect(view.players).toEqual([
      {
        playerId: other.playerId,
        handle: expect.stringContaining("Pr "),
        epithet: null,
        shipPrefix: null,
        decoratedHandle: expect.stringContaining("Pr "),
        cloaked: false,
      },
    ]);

    await close();
    await new Promise((r) => setTimeout(r, 100));
    const gone = await db.select().from(presenceSessions).where(eq(presenceSessions.playerId, other.playerId));
    expect(gone).toEqual([]);
  });

  it("two concurrent streams: closing ONE keeps presence; only the last close removes it", async () => {
    const w = await presenceWorld();
    const viewer = await enroll(w.id);
    const other = await enroll(w.id);

    const closeA = await connect(other.caller, w.id);
    const closeB = await connect(other.caller, w.id);
    expect(presenceRefCount(other.playerId)).toBe(2);

    await closeA();
    await new Promise((r) => setTimeout(r, 100));
    const still = await db.select().from(presenceSessions).where(eq(presenceSessions.playerId, other.playerId));
    expect(still).toHaveLength(1);
    expect((await viewer.caller.live.presence()).players.map((p: { playerId: string }) => p.playerId)).toEqual([other.playerId]);

    await closeB();
    await new Promise((r) => setTimeout(r, 100));
    const gone = await db.select().from(presenceSessions).where(eq(presenceSessions.playerId, other.playerId));
    expect(gone).toEqual([]);
    expect(presenceRefCount(other.playerId)).toBe(0);
  });

  it("the heartbeat UPSERTS: a row deleted elsewhere (another device's instance) comes back", async () => {
    const w = await presenceWorld();
    const other = await enroll(w.id);
    // Fake only setInterval so the 60s heartbeat can be driven; the
    // connect helper's setTimeout waits stay real.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const close = await connect(other.caller, w.id);
      // Another instance's last stream closed and deleted the shared row.
      await db.delete(presenceSessions).where(eq(presenceSessions.playerId, other.playerId));
      vi.advanceTimersByTime(60_000);
      await new Promise((r) => setTimeout(r, 200));
      const back = await db.select().from(presenceSessions).where(eq(presenceSessions.playerId, other.playerId));
      expect(back).toHaveLength(1);
      await close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("deltas (§2): a connected player's move dirties both sectors over bbs_presence; offline moves are silent", async () => {
    const id = `prs-mv-${randomUUID().slice(0, 8)}`;
    await db
      .insert(galaxies)
      .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
    await db.insert(sectors).values([
      { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
      { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
    ]);
    const { sectorLinks } = await import("@bbs/db");
    await db.insert(sectorLinks).values([
      { galaxyId: id, fromSector: 0, toSector: 1 },
      { galaxyId: id, fromSector: 1, toSector: 0 },
    ]);

    const mover = await enroll(id);
    const stop = startEventBus(DATABASE_URL);
    const deltas: PresenceDelta[] = [];
    const collect = (d: unknown) => deltas.push(d as PresenceDelta);
    eventBus.on("presence", collect);
    try {
      await new Promise((r) => setTimeout(r, 300)); // LISTEN attach

      // Offline move: no session row → silent.
      await mover.caller.nav.move({ fromSector: 0, toSector: 1 });
      await new Promise((r) => setTimeout(r, 300));
      expect(deltas.filter((d) => d.galaxyId === id)).toEqual([]);

      // Connected move: both sectors dirty (connect itself pings too).
      const close = await connect(mover.caller, id);
      await mover.caller.nav.move({ fromSector: 1, toSector: 0 });
      await new Promise((r) => setTimeout(r, 400));
      const mine = deltas.filter((d) => d.galaxyId === id).map((d) => d.sectorNumber);
      expect(mine).toContain(1); // left
      expect(mine).toContain(0); // entered
      await close();
    } finally {
      eventBus.off("presence", collect);
      await stop();
    }
  });

  it("landed ships and low-StarNav-cloaked ships are absent; stale sessions sweep", async () => {
    const w = await presenceWorld();
    const viewer = await enroll(w.id);
    const parked = await enroll(w.id);
    const ghost = await enroll(w.id);

    const closers = [await connect(parked.caller, w.id), await connect(ghost.caller, w.id)];
    try {
      // Landed → absent.
      await db.update(ships).set({ landedOnPlanet: randomUUID() }).where(eq(ships.playerId, parked.playerId));
      // Cloaked → absent to a StarNav-0 viewer, badged to a StarNav-4 viewer.
      await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, ghost.playerId));

      const view = await viewer.caller.live.presence();
      expect(view.players).toEqual([]);

      await db
        .update(ships)
        .set({ upgrades: { starNav: { installed: true, level: 4 } } })
        .where(eq(ships.playerId, viewer.playerId));
      const sharpEyes = await viewer.caller.live.presence();
      expect(sharpEyes.players).toEqual([
        {
          playerId: ghost.playerId,
          handle: expect.any(String),
          epithet: null,
          shipPrefix: null,
          decoratedHandle: expect.any(String),
          cloaked: true,
        },
      ]);

      // Stale sweep: a crashed instance's row dies past the TTL.
      await db
        .update(presenceSessions)
        .set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) })
        .where(eq(presenceSessions.playerId, ghost.playerId));
      await runPresenceSweep(db);
      const remaining = await db.select().from(presenceSessions).where(eq(presenceSessions.playerId, ghost.playerId));
      expect(remaining).toEqual([]);
    } finally {
      for (const close of closers) await close();
    }
  });
});
