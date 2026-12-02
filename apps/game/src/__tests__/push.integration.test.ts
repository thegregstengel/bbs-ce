/**
 * Outbound push pipeline (gap inventory #42/#43) over real Postgres.
 *
 * WHY THIS FILE OWNS A SCRATCH DATABASE: the `push` key is GLOBAL config and
 * this suite arms it. Flipping it on the shared database while
 * `fileParallelism: true` would start deciding pushes for every other suite's
 * players — the same reasoning `platform.integration.test.ts` documents for
 * maintenance mode, and the same solution.
 *
 * The first test is the one that matters: NOTHING SENDS WHILE DISABLED.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  outboxEvents,
  players,
  presenceSessions,
  pushSends,
  pushTokens,
  users,
  type Db,
} from "@bbs/db";
import { NOTIFICATION_PREF_CATEGORIES } from "@bbs/contracts";
import { DEFAULT_PUSH_CONFIG, PUSH_RULES, type PushConfig } from "@bbs/domain";
import {
  dispatchOutbox,
  fcmSink,
  runPushPass,
  type OutboxEvent,
  type PushDeliveryOutcome,
  type PushMessage,
  type PushTransport,
} from "@bbs/jobs";

const BASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const SCRATCH_DB = `bbs_push_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const withDatabase = (name: string) => BASE_URL.replace(/\/[^/?]*(\?|$)/, `/${name}$1`);
const MIGRATIONS = new URL("../../../../packages/db/migrations", import.meta.url).pathname;

let db: Db;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Records what it was asked to send; can be told to fail or to hang. */
function fakeTransport(
  behavior: {
    outcome?: (message: PushMessage) => PushDeliveryOutcome;
    throws?: Error;
    hangMs?: number;
  } = {}
): PushTransport & { sent: PushMessage[]; calls: number } {
  const sent: PushMessage[] = [];
  const transport = {
    name: "fake",
    sent,
    calls: 0,
    async send(messages: PushMessage[]) {
      transport.calls += 1;
      if (behavior.throws) throw behavior.throws;
      if (behavior.hangMs) await new Promise((resolve) => setTimeout(resolve, behavior.hangMs));
      sent.push(...messages);
      return messages.map((m) => behavior.outcome?.(m) ?? { token: m.token, ok: true });
    },
  };
  return transport;
}

let worldSeq = 0;

async function world(): Promise<string> {
  const id = `push-${randomUUID().slice(0, 8)}-${worldSeq++}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", seed: "s", sectorCount: 100 });
  return id;
}

interface Captain {
  uid: string;
  playerId: string;
}

async function captain(galaxyId: string, over: { prefs?: Record<string, boolean>; pushSettings?: unknown } = {}): Promise<Captain> {
  const uid = `pu-${randomUUID().replace(/-/g, "").slice(0, 14)}`;
  await db.insert(users).values({
    id: uid,
    displayName: uid,
    notificationPrefs: over.prefs ?? {},
    pushSettings: over.pushSettings ?? {},
  });
  const [player] = await db
    .insert(players)
    .values({ userId: uid, galaxyId, handle: uid.slice(0, 16), sectorNumber: 1 })
    .returning();
  return { uid, playerId: player!.id };
}

async function withToken(uid: string, platform = "android"): Promise<string> {
  const token = `tok-${randomUUID()}`;
  await db.insert(pushTokens).values({ userId: uid, token, platform });
  return token;
}

/** Write the `push` config row RAW — exactly what an operator's paste does. */
async function setPushConfig(value: unknown): Promise<void> {
  await db.delete(gameConfig).where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "push")));
  if (value !== undefined) {
    await db.insert(gameConfig).values({ scope: "global", key: "push", version: 1, value, active: true, updatedBy: "test" });
  }
}

/** Bypass the config cache: the pass takes its config through this seam. */
const armed = (over: Partial<PushConfig> = {}) => async () => ({ ...DEFAULT_PUSH_CONFIG, enabled: true, ...over });

let eventSeq = 1;
function event(over: Partial<OutboxEvent> & { eventType: string }): OutboxEvent {
  return {
    id: eventSeq++,
    galaxyId: null,
    playerId: null,
    payload: {},
    createdAt: new Date(),
    ...over,
  };
}

const pass = (events: OutboxEvent[], config: () => Promise<PushConfig>, transport: PushTransport, now = new Date()) =>
  runPushPass(db, events, { transport, clock: () => now, loadConfig: config });

beforeAll(async () => {
  const root = postgres(withDatabase("postgres"), { max: 1 });
  await root.unsafe(`create database ${SCRATCH_DB}`);
  await root.end();
  const sql = postgres(withDatabase(SCRATCH_DB), { max: 1 });
  await migrate(drizzle(sql), { migrationsFolder: MIGRATIONS });
  await sql.end();
  db = createDb(withDatabase(SCRATCH_DB));
}, 180_000);

afterAll(async () => {
  const root = postgres(withDatabase("postgres"), { max: 1 });
  await root.unsafe(`drop database if exists ${SCRATCH_DB} with (force)`).catch(() => {});
  await root.end();
});

// ---------------------------------------------------------------------------

describe("the inert ship", () => {
  it("nothing sends while disabled — with no config row at all", async () => {
    await setPushConfig(undefined);
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();

    // The REAL accessor, reading the REAL (absent) config row.
    const stats = await runPushPass(db, [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })], {
      transport,
      clock: () => new Date(),
      loadConfig: (await import("@bbs/jobs")).getPushConfig,
    });

    expect(stats).toBeNull();
    expect(transport.calls).toBe(0);
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, me.uid))).toEqual([]);
  });

  it('nothing sends when the config row says the STRING "true"', async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();
    const config = async () => (await import("@bbs/domain")).pushConfig({ enabled: "true" });

    const stats = await pass([event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })], config, transport);
    expect(stats).toBeNull();
    expect(transport.calls).toBe(0);
  });

  it("the whole pipeline runs and sends nothing in dryRun", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();

    const stats = await pass(
      [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g, payload: { cause: "combat" } })],
      armed({ dryRun: true }),
      transport
    );

    expect(stats?.decided).toBe(1);
    expect(transport.calls).toBe(0); // decided, ledgered, never sent
    const [ledger] = await db.select().from(pushSends).where(eq(pushSends.userId, me.uid));
    expect(ledger).toMatchObject({ dryRun: true, tokensAttempted: 1, tokensDelivered: 0 });
  });
});

describe("delivery", () => {
  it("sends one message per device to the right captain", async () => {
    const g = await world();
    const me = await captain(g);
    const bystander = await captain(g);
    const phone = await withToken(me.uid, "android");
    const laptop = await withToken(me.uid, "web");
    await withToken(bystander.uid);
    const transport = fakeTransport();

    const stats = await pass(
      [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g, payload: { cause: "a mine", sectorNumber: 42 } })],
      armed(),
      transport
    );

    expect(stats?.decided).toBe(1);
    expect(transport.sent.map((m) => m.token).sort()).toEqual([phone, laptop].sort());
    // The platform tag rides through — it decides the FCM message shape.
    expect(transport.sent.find((m) => m.token === laptop)!.platform).toBe("web");
    expect(transport.sent[0]!.title).toBe("Your ship was destroyed");
    expect(transport.sent[0]!.body).toContain("sector 42");
    // The bystander is untouched.
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, bystander.uid))).toEqual([]);
  });

  it("the SEASON CLOCK broadcast reaches the galaxy, and stops at its border", async () => {
    const here = await world();
    const elsewhere = await world();
    const a = await captain(here);
    const b = await captain(here);
    const outsider = await captain(elsewhere);
    for (const c of [a, b, outsider]) await withToken(c.uid);
    const transport = fakeTransport();

    const stats = await pass(
      [event({ eventType: "SeasonEndingSoon", playerId: null, galaxyId: here, payload: { seasonName: "Season One", label: "24 hours left" } })],
      armed(),
      transport
    );

    expect(stats?.decided).toBe(2);
    expect(transport.sent).toHaveLength(2);
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, outsider.uid))).toEqual([]);
  });

  it("a PUBLIC event on a personal rule reaches nobody", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();

    // A ShipDestroyed row with a null player_id is the public lane. If this
    // ever fans out, every player in the galaxy gets someone else's news.
    const stats = await pass([event({ eventType: "ShipDestroyed", playerId: null, galaxyId: g })], armed(), transport);
    expect(stats?.decided).toBe(0);
    expect(stats?.skips.public_event).toBe(1);
    expect(transport.calls).toBe(0);
  });

  it("high-volume feed events are ignored entirely", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();

    const stats = await pass(
      ["TradeExecuted", "PlayerMoved", "PlayerWarped", "GoalTierClaimed", "OrdnanceTriggered"].map((eventType) =>
        event({ eventType, playerId: me.playerId, galaxyId: g })
      ),
      armed(),
      transport
    );
    expect(stats).toBeNull(); // filtered before a single query ran
    expect(transport.calls).toBe(0);
  });
});

describe("player control", () => {
  it("a player who opted out is never sent to", async () => {
    const g = await world();
    const off = await captain(g, { prefs: { pushEnabled: false } });
    const noCombat = await captain(g, { prefs: { combat: false } });
    const on = await captain(g);
    for (const c of [off, noCombat, on]) await withToken(c.uid);
    const transport = fakeTransport();

    const stats = await pass(
      [off, noCombat, on].map((c) => event({ eventType: "ShipDestroyed", playerId: c.playerId, galaxyId: g })),
      armed(),
      transport
    );

    expect(stats?.decided).toBe(1);
    expect(stats?.skips.master_off).toBe(1);
    expect(stats?.skips.opted_out).toBe(1);
    expect(transport.sent).toHaveLength(1);
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, off.uid))).toEqual([]);
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, noCombat.uid))).toEqual([]);
  });

  it("quiet hours are honored server-side — the push is never sent, not merely silenced", async () => {
    const g = await world();
    const asleep = await captain(g, {
      pushSettings: { quietHours: { enabled: true, startHour: 22, endHour: 7, utcOffsetMinutes: 0 } },
    });
    await withToken(asleep.uid);
    const transport = fakeTransport();

    const threeAm = new Date("2026-08-06T03:00:00.000Z");
    const stats = await pass(
      [event({ eventType: "ShipDestroyed", playerId: asleep.playerId, galaxyId: g })],
      armed(),
      transport,
      threeAm
    );
    expect(stats?.skips.quiet_hours).toBe(1);
    expect(transport.calls).toBe(0);

    // Same player, same event, mid-afternoon: it goes.
    const threePm = new Date("2026-08-06T15:00:00.000Z");
    const awake = await pass(
      [event({ eventType: "ShipDestroyed", playerId: asleep.playerId, galaxyId: g })],
      armed(),
      transport,
      threePm
    );
    expect(awake?.decided).toBe(1);
  });

  it("a player who is IN THE APP is not pushed at", async () => {
    const g = await world();
    const here = await captain(g);
    await withToken(here.uid);
    await db.insert(presenceSessions).values({ playerId: here.playerId, galaxyId: g, lastSeenAt: new Date() });
    const transport = fakeTransport();

    const stats = await pass([event({ eventType: "ShipDestroyed", playerId: here.playerId, galaxyId: g })], armed(), transport);
    expect(stats?.skips.present).toBe(1);
    expect(transport.calls).toBe(0);
  });
});

describe("coalescing", () => {
  it("forty events in one tick produce ONE notification", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();

    const burst = Array.from({ length: 40 }, () =>
      event({ eventType: "LimpetAttached", playerId: me.playerId, galaxyId: g, payload: { targetHandle: "Mark", sectorNumber: 7 } })
    );
    const stats = await pass(burst, armed(), transport);

    expect(stats?.decided).toBe(1);
    expect(stats?.skips.coalesced).toBe(39);
    expect(transport.sent).toHaveLength(1);
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, me.uid))).toHaveLength(1);
  });

  it("coalescing survives ACROSS passes — the ledger, not in-memory state", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();
    const now = new Date();

    await pass([event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })], armed(), transport, now);
    const second = await pass(
      [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })],
      armed(),
      transport,
      new Date(now.getTime() + 60_000)
    );

    expect(second?.skips.coalesced).toBe(1);
    expect(transport.sent).toHaveLength(1);

    // Past the window, it buzzes again.
    const third = await pass(
      [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })],
      armed(),
      transport,
      new Date(now.getTime() + DEFAULT_PUSH_CONFIG.coalesceWindowMs + 1_000)
    );
    expect(third?.decided).toBe(1);
  });

  it("the hourly ceiling caps a player who keeps getting hit", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const transport = fakeTransport();
    const start = new Date("2026-08-06T12:00:00.000Z");

    // Alternating collapse keys, spaced past the 15-minute coalescing window
    // but all inside ONE hour, so only the ceiling can stop them.
    let decided = 0;
    for (let i = 0; i < 5; i++) {
      const at = new Date(start.getTime() + i * 12 * 60_000); // 0, 12, 24, 36, 48
      const type = i % 2 === 0 ? "ShipDestroyed" : "LimpetAttached";
      const stats = await pass([event({ eventType: type, playerId: me.playerId, galaxyId: g })], armed({ maxPerHour: 2 }), transport, at);
      decided += stats?.decided ?? 0;
    }
    expect(decided).toBe(2);

    // The ceiling is a ROLLING hour, not a bucket: once the early sends age
    // out, the player can be reached again. A cap that never released would
    // mean one bad afternoon silences someone for the rest of the season.
    const later = await pass(
      [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })],
      armed({ maxPerHour: 2 }),
      transport,
      new Date(start.getTime() + 2 * 3_600_000)
    );
    expect(later?.decided).toBe(1);
  });
});

describe("token lifecycle", () => {
  it("prunes a token FCM says is gone, and keeps a token that merely failed", async () => {
    const g = await world();
    const me = await captain(g);
    const dead = await withToken(me.uid);
    const flaky = await withToken(me.uid);
    const good = await withToken(me.uid);

    const transport = fakeTransport({
      outcome: (m) =>
        m.token === dead
          ? { token: m.token, ok: false, errorCode: "UNREGISTERED" }
          : m.token === flaky
            ? { token: m.token, ok: false, errorCode: "UNAVAILABLE" }
            : { token: m.token, ok: true },
    });

    const stats = await pass([event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })], armed(), transport);
    expect(stats?.pruned).toBe(1);

    const remaining = await db.select().from(pushTokens).where(eq(pushTokens.userId, me.uid));
    expect(remaining.map((r: (typeof remaining)[number]) => r.token).sort()).toEqual([flaky, good].sort());
    expect(remaining.find((r: (typeof remaining)[number]) => r.token === flaky)!.failureCount).toBe(1);
    expect(remaining.find((r: (typeof remaining)[number]) => r.token === good)!.lastSuccessAt).not.toBeNull();
  });

  it("parks a token that strikes out, and never deletes it", async () => {
    const g = await world();
    const me = await captain(g);
    const flaky = await withToken(me.uid);
    const transport = fakeTransport({ outcome: (m) => ({ token: m.token, ok: false, errorCode: "INTERNAL" }) });
    const start = new Date("2026-08-06T12:00:00.000Z");

    for (let i = 0; i < 3; i++) {
      await pass(
        [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })],
        armed({ tokenFailureThreshold: 2 }),
        transport,
        new Date(start.getTime() + i * 20 * 60_000)
      );
    }

    const [row] = await db.select().from(pushTokens).where(eq(pushTokens.token, flaky));
    expect(row).toBeDefined(); // parked, NOT deleted
    expect(row!.disabledAt).not.toBeNull();

    // A parked token is skipped by the sender…
    const transport2 = fakeTransport();
    await pass(
      [event({ eventType: "LimpetAttached", playerId: me.playerId, galaxyId: g })],
      armed(),
      transport2,
      new Date(start.getTime() + 3 * 3_600_000)
    );
    expect(transport2.sent).toHaveLength(0);

    // …and un-parked the moment the device re-registers.
    const { registerPushToken } = await import("../repos/push.js");
    await registerPushToken(db, { userId: me.uid, token: flaky, platform: "android" });
    const [revived] = await db.select().from(pushTokens).where(eq(pushTokens.token, flaky));
    expect(revived!.disabledAt).toBeNull();
    expect(revived!.failureCount).toBe(0);
  });

  it("a token moves with the device when a phone changes hands", async () => {
    const g = await world();
    const first = await captain(g);
    const second = await captain(g);
    const { registerPushToken } = await import("../repos/push.js");
    const token = `tok-${randomUUID()}`;

    await registerPushToken(db, { userId: first.uid, token, platform: "android" });
    await registerPushToken(db, { userId: second.uid, token, platform: "android" });

    const rows = await db.select().from(pushTokens).where(eq(pushTokens.token, token));
    expect(rows).toHaveLength(1); // never duplicated
    expect(rows[0]!.userId).toBe(second.uid); // the old owner stops receiving
  });
});

describe("failure containment", () => {
  it("an FCM outage does not break the tick or wedge the dispatcher", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    await setPushConfig({ enabled: true });

    // The event rides the real outbox and the real dispatcher, with a
    // transport that throws the way a dead third party throws.
    await db.insert(outboxEvents).values({
      galaxyId: g,
      playerId: me.playerId,
      eventType: "ShipDestroyed",
      payload: { cause: "combat" },
    });

    const exploding = fakeTransport({ throws: new Error("FCM is down") });
    const errors: unknown[] = [];
    const result = await dispatchOutbox(db, {
      sinks: [fcmSink(db, { transport: exploding, onError: (err) => errors.push(err) })],
    });

    // The batch was delivered and marked. The outbox is NOT stuck.
    expect(result.dispatched).toBeGreaterThanOrEqual(1);
    const stuck = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g));
    expect(stuck.every((r: (typeof stuck)[number]) => r.processedAt !== null)).toBe(true);

    // A second pass finds nothing left — no infinite retry of a failing send.
    expect((await dispatchOutbox(db, { sinks: [] })).dispatched).toBe(0);
    await setPushConfig(undefined);
  });

  it("a hung transport times out instead of holding the dispatcher open", async () => {
    const g = await world();
    const me = await captain(g);
    await withToken(me.uid);
    const hung = fakeTransport({ hangMs: 2_000 });

    const started = Date.now();
    const stats = await pass(
      [event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })],
      armed({ deliveryTimeoutMs: 150 }),
      hung
    );
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(stats?.delivered).toBe(0);

    // The ledger still recorded the attempt, so the retry coalesces rather
    // than re-firing into the same hung endpoint.
    expect(await db.select().from(pushSends).where(eq(pushSends.userId, me.uid))).toHaveLength(1);
    // The token is untouched — not pruned AND not even struck. A call that
    // never completed says nothing about any particular device.
    const [token] = await db.select().from(pushTokens).where(eq(pushTokens.userId, me.uid));
    expect(token).toBeDefined();
    expect(token!.failureCount).toBe(0);
    expect(token!.disabledAt).toBeNull();
  });

  it("a player who left the season between the write and the pass is skipped cleanly", async () => {
    const g = await world();
    const gone = await captain(g);
    await withToken(gone.uid);
    await db.update(players).set({ leftAt: new Date() }).where(eq(players.id, gone.playerId));
    const transport = fakeTransport();

    const stats = await pass([event({ eventType: "ShipDestroyed", playerId: gone.playerId, galaxyId: g })], armed(), transport);
    expect(stats?.skips.no_recipient).toBe(1);
    expect(stats?.decided).toBe(0);
    expect(transport.calls).toBe(0);
  });

  it("a broadcast into an empty galaxy is a no-op", async () => {
    const g = await world(); // nobody enrolled
    const transport = fakeTransport();
    const stats = await pass(
      [event({ eventType: "SeasonEndingSoon", playerId: null, galaxyId: g, payload: { seasonName: "S", label: "1 hour left" } })],
      armed(),
      transport
    );
    expect(stats?.decided).toBe(0);
    expect(transport.calls).toBe(0);
  });

  it("a player with no registered device costs nothing and breaks nothing", async () => {
    const g = await world();
    const me = await captain(g); // no token
    const transport = fakeTransport();
    const stats = await pass([event({ eventType: "ShipDestroyed", playerId: me.playerId, galaxyId: g })], armed(), transport);
    expect(stats?.decided).toBe(1);
    expect(stats?.messages).toBe(0);
    expect(transport.calls).toBe(0);
    const [ledger] = await db.select().from(pushSends).where(eq(pushSends.userId, me.uid));
    expect(ledger!.tokensAttempted).toBe(0);
  });
});

describe("the one-copy rule", () => {
  it("every rule category exists in NOTIFICATION_PREF_CATEGORIES", () => {
    // Domain cannot import contracts, so the drift guard lives here — where
    // both are importable. A rule keyed to a category the Settings screen
    // does not render would be an un-opt-outable notification.
    for (const rule of PUSH_RULES) {
      expect(NOTIFICATION_PREF_CATEGORIES as readonly string[]).toContain(rule.category);
    }
  });
});
