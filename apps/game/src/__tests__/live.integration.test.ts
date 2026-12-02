/** Live events — S2 leg 4: subscription filtering + the pg_notify round trip. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { bans, createDb, galaxies, outboxEvents, players, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { EVENTS_CHANNEL, dispatchOutbox, pgNotifySink } from "@bbs/jobs";
import { appRouter } from "../router.js";
import { emitLiveEvent, emitPresenceDeltaLocal, emitRevocationLocal, eventBus, startEventBus, type LiveEvent } from "../live.js";
import { MAX_SUBSCRIPTIONS_PER_UID, openSubscriptionCount } from "../routers/live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function liveWorld() {
  const id = `live-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `live-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Lv ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

/** Collect n yielded events, emitting the given bus events once the stream is attached. */
async function collect(stream: AsyncIterable<any>, emits: LiveEvent[], n: number): Promise<any[]> {
  const received: any[] = [];
  // The generator arms presence (db writes) before on(eventBus, …) — give it room.
  setTimeout(() => emits.forEach(emitLiveEvent), 400);
  for await (const event of stream) {
    received.push(event);
    if (received.length >= n) break; // breaking calls .return() and detaches the bus listener
  }
  return received;
}

/** pg_notify a throwaway envelope until this process's LISTEN echoes it onto the bus. */
async function waitForListen(galaxyId: string): Promise<void> {
  const probeType = `Probe-${randomUUID()}`;
  let probed = false;
  const onProbe = (e: LiveEvent) => {
    if (e.eventType === probeType) probed = true;
  };
  eventBus.on("event", onProbe);
  try {
    const probe: LiveEvent = { id: 0, galaxyId, playerId: null, eventType: probeType, payload: null };
    for (let i = 0; i < 100 && !probed; i++) {
      await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(probe)})`);
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    eventBus.off("event", onProbe);
  }
  if (!probed) throw new Error("LISTEN never attached");
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "live-tests");
  await seedShipCatalog(db, "live-tests");
});

describe("live.events subscription", () => {
  it("delivers my galaxy's public channel + my private channel, nothing else", async () => {
    const w = await liveWorld();
    const me = await enroll(w.id);
    const stream = await me.caller.live.events();

    const received = await collect(
      stream,
      [
        { id: 1, galaxyId: "some-other-galaxy", playerId: null, eventType: "PortCaptured" }, // wrong galaxy
        { id: 2, galaxyId: w.id, playerId: randomUUID(), eventType: "CombatResolved" }, // someone else's private
        { id: 3, galaxyId: w.id, playerId: null, eventType: "PlanetClaimed", payload: { sectorNumber: 0 } }, // public — mine
        { id: 4, galaxyId: w.id, playerId: me.playerId, eventType: "CombatResolved", payload: { won: false } }, // private — mine
      ],
      2
    );

    expect(received.map((e) => e.id)).toEqual([3, 4]);
    expect(received[0]).toMatchObject({ eventType: "PlanetClaimed", private: false, payload: { sectorNumber: 0 } });
    expect(received[1]).toMatchObject({ eventType: "CombatResolved", private: true });
    // The break detached us from the bus.
    expect(eventBus.listenerCount("event")).toBe(0);
  });

  it("pg_notify round trip: outbox event → LISTEN bus → subscriber", async () => {
    const w = await liveWorld();
    const me = await enroll(w.id);
    const stop = startEventBus(DATABASE_URL);
    try {
      // LISTEN attaches asynchronously. A fixed sleep raced under a parallel
      // run (2026-09-30 full-suite flake): probe the channel until the bus
      // echoes the probe back, which is the only honest "ready".
      await waitForListen(w.id);
      const stream = await me.caller.live.events();
      // Enrollment just wrote its own outbox events — skip past anything
      // that isn't the wire-test marker. The marker must be a curated type
      // (live.events filters non-corp-lane events to RECAP_EVENT_TYPES).
      const receivedPromise = (async () => {
        for await (const event of stream) {
          if (event.eventType === "AdminAnnouncement") return event;
        }
        return null;
      })();

      await db.insert(outboxEvents).values({ galaxyId: w.id, playerId: null, eventType: "AdminAnnouncement", payload: { hello: "ws" } });
      // Earlier tests' unprocessed events dispatch too — the galaxy filter drops them.
      let result = { claimed: 0, dispatched: 0 };
      do {
        result = await dispatchOutbox(db, { sinks: [pgNotifySink(db)], batchSize: 500 });
      } while (result.claimed > 0);

      const event = await Promise.race([
        receivedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("no event within 5s")), 5_000)),
      ]);
      expect(event).toMatchObject({ eventType: "AdminAnnouncement", private: false, payload: { hello: "ws" } });
    } finally {
      await stop();
    }
  });
});

/**
 * Security review A11 (2026-08-04): a subscription runs its auth middleware
 * exactly ONCE, at connect. Before this, a player banned mid-stream kept
 * receiving the galaxy feed and their private lane until the instance
 * recycled — past their own ID token's hour.
 */
describe("live.events revocation", () => {
  it("drops a revoked account's stream with FORBIDDEN", async () => {
    const w = await liveWorld();
    const me = await enroll(w.id);
    const stream = await me.caller.live.events();
    const consumed = (async () => {
      for await (const _event of stream) {
        /* drain until we're cut off */
      }
    })();
    setTimeout(() => emitRevocationLocal({ uid: me.uid }), 300);
    await expect(consumed).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(eventBus.listenerCount("event")).toBe(0);
    expect(eventBus.listenerCount("revoke")).toBe(0);
  });

  it("a ban row written by ANY writer reaches every instance: bans → trigger → pg_notify → stream drop", async () => {
    const w = await liveWorld();
    const me = await enroll(w.id);
    const stop = startEventBus(DATABASE_URL);
    try {
      await new Promise((r) => setTimeout(r, 300)); // LISTEN attaches asynchronously
      const stream = await me.caller.live.events();
      const consumed = (async () => {
        for await (const _event of stream) {
          /* drain */
        }
      })();
      await new Promise((r) => setTimeout(r, 500)); // let the generator arm its kill switch
      // A raw insert stands in for EVERY writer that isn't admin.bans.ban (a
      // job, a DBA at a psql prompt) — which is why the NOTIFY lives in a DB
      // trigger. The console path is covered in bans.integration.test.ts.
      await db.insert(bans).values({ scope: "account", value: me.uid, reason: "ws revocation test", createdBy: "test" });
      await expect(
        Promise.race([
          consumed,
          new Promise((_r, reject) => setTimeout(() => reject(new Error("stream survived the ban for 5s")), 5_000)),
        ])
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await stop();
    }
  }, 20_000);

  it("caps concurrent subscriptions per account", async () => {
    const w = await liveWorld();
    const me = await enroll(w.id);
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_UID; i++) {
      const stream = (await me.caller.live.presenceStream()) as AsyncGenerator<unknown>;
      // The slot is claimed when the generator body runs, i.e. on first pull.
      pending.push(stream.next().catch(() => undefined));
      await new Promise((r) => setImmediate(r));
    }
    expect(openSubscriptionCount(me.uid)).toBe(MAX_SUBSCRIPTIONS_PER_UID);

    const overflow = (await me.caller.live.presenceStream()) as AsyncGenerator<unknown>;
    await expect(overflow.next()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    // A rejected claim must not consume a slot of its own.
    expect(openSubscriptionCount(me.uid)).toBe(MAX_SUBSCRIPTIONS_PER_UID);

    // Tear them all down through the revocation path and confirm every slot
    // comes back — a leaked slot would lock the account out permanently.
    // (The wait lets every generator finish arming its kill switch first.)
    await new Promise((r) => setTimeout(r, 500));
    emitRevocationLocal({ uid: me.uid });
    await Promise.all(pending);
    await new Promise((r) => setImmediate(r));
    expect(openSubscriptionCount(me.uid)).toBe(0);
  }, 20_000);
});

/**
 * Security review A12: the presence stream was filtered on galaxy alone, which
 * made it a galaxy-wide traffic map — identity never leaked, but existence and
 * timing did. It is scoped to the subscriber's own sector now, which is all
 * the client has ever consumed.
 */
describe("live.presenceStream scoping", () => {
  it("delivers pings for my sector and drops the rest of the galaxy", async () => {
    const w = await liveWorld();
    const me = await enroll(w.id);
    const stream = (await me.caller.live.presenceStream()) as AsyncGenerator<{ sectorNumber: number }>;
    const first = stream.next();
    await new Promise((r) => setTimeout(r, 300));
    emitPresenceDeltaLocal({ galaxyId: w.id, sectorNumber: 4242 }); // elsewhere — must not arrive
    emitPresenceDeltaLocal({ galaxyId: "some-other-galaxy", sectorNumber: 0 }); // wrong galaxy
    emitPresenceDeltaLocal({ galaxyId: w.id, sectorNumber: 0 }); // mine
    const received = await Promise.race([
      first,
      new Promise((_r, reject) => setTimeout(() => reject(new Error("no delta within 5s")), 5_000)),
    ]);
    expect((received as IteratorResult<{ sectorNumber: number }>).value).toMatchObject({ sectorNumber: 0 });
    await stream.return(undefined as never).catch(() => {});
  });
});

/**
 * Corp membership notices: the per-player CorpMemberJoined/Left/Kicked rows
 * are PRIVATE and corp-stamped. The corp re-check used to swallow them for
 * the very player they address (a kicked player is no longer a member), and
 * crewmates never saw them at all — they get CorpRosterChanged instead.
 */
describe("live.events corp membership notices", () => {
  it("my own private corp notice passes regardless of membership; the corp lane stays members-only", async () => {
    const w = await liveWorld();
    const leader = await enroll(w.id);
    const outsider = await enroll(w.id);
    await db.update(players).set({ xp: 250_000, level: 50, credits: 100_000 }).where(eq(players.id, leader.playerId));
    const { corp } = await leader.caller.corps.create({ name: `Lane ${randomUUID().slice(0, 6)}` });
    const rival = randomUUID();

    // Leader (a member of `corp`) sees roster changes for their own corp only.
    const leaderGot = await collect(
      await leader.caller.live.events(),
      [
        { id: 11, galaxyId: w.id, playerId: null, eventType: "CorpRosterChanged", payload: { corpId: rival, reason: "member_joined" } },
        { id: 12, galaxyId: w.id, playerId: null, eventType: "CorpRosterChanged", payload: { corpId: corp.id, reason: "member_kicked" } },
      ],
      1
    );
    expect(leaderGot.map((e) => e.id)).toEqual([12]);

    // Outsider (in no corp): their own kick notice arrives; the corp's lane
    // traffic and someone else's notice do not.
    const outsiderGot = await collect(
      await outsider.caller.live.events(),
      [
        { id: 21, galaxyId: w.id, playerId: null, eventType: "CorpRosterChanged", payload: { corpId: corp.id, reason: "member_kicked" } },
        { id: 22, galaxyId: w.id, playerId: randomUUID(), eventType: "CorpMemberKicked", payload: { corpId: corp.id } },
        {
          id: 23,
          galaxyId: w.id,
          playerId: outsider.playerId,
          eventType: "CorpMemberKicked",
          payload: { corpId: corp.id, by: leader.playerId },
        },
      ],
      1
    );
    expect(outsiderGot.map((e) => e.id)).toEqual([23]);
    expect(outsiderGot[0]).toMatchObject({ eventType: "CorpMemberKicked", private: true, payload: { corpId: corp.id } });
  });
});
