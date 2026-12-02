/**
 * S1.6 outbox dispatcher — batch claiming, sink delivery, idempotence,
 * failure retry, NOTIFY end-to-end over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { and, eq, isNull } from "drizzle-orm";
import { createDb, outboxEvents, type Db } from "@bbs/db";
import { dispatchOutbox, pgNotifySink, EVENTS_CHANNEL, type OutboxEvent, type OutboxSink } from "@bbs/jobs";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;

function captureSink(store: OutboxEvent[]): OutboxSink {
  return { name: "capture", deliver: async (events) => void store.push(...events) };
}

async function seedEvents(galaxyId: string, count: number): Promise<void> {
  await db.insert(outboxEvents).values(
    Array.from({ length: count }, (_, i) => ({
      galaxyId,
      playerId: null,
      eventType: "TestEvent",
      payload: { i },
    }))
  );
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  // Drain anything left over from other suites so counts are exact.
  await dispatchOutbox(db, { sinks: [], batchSize: 10_000 });
});

describe("dispatchOutbox", () => {
  it("claims in id order, delivers to every sink, marks processed exactly once", async () => {
    const g = `obx-${randomUUID().slice(0, 8)}`;
    await seedEvents(g, 5);
    const seen: OutboxEvent[] = [];

    const first = await dispatchOutbox(db, { sinks: [captureSink(seen)] });
    expect(first.dispatched).toBeGreaterThanOrEqual(5);
    const mine = seen.filter((e) => e.galaxyId === g);
    expect(mine.map((e) => (e.payload as { i: number }).i)).toEqual([0, 1, 2, 3, 4]); // id order

    // Idempotent: nothing left.
    const second = await dispatchOutbox(db, { sinks: [captureSink(seen)] });
    expect(second.dispatched).toBe(0);
    const unprocessed = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), isNull(outboxEvents.processedAt)));
    expect(unprocessed).toEqual([]);
  });

  it("a sink failure aborts the batch — events stay claimed-for-retry, then succeed", async () => {
    const g = `obx-${randomUUID().slice(0, 8)}`;
    await seedEvents(g, 3);
    const failing: OutboxSink = {
      name: "flaky",
      deliver: async () => {
        throw new Error("downstream down");
      },
    };
    await expect(dispatchOutbox(db, { sinks: [failing] })).rejects.toThrow("downstream down");
    const unprocessed = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), isNull(outboxEvents.processedAt)));
    expect(unprocessed).toHaveLength(3); // nothing was marked

    const seen: OutboxEvent[] = [];
    await dispatchOutbox(db, { sinks: [captureSink(seen)] });
    expect(seen.filter((e) => e.galaxyId === g)).toHaveLength(3); // retry delivered
  });

  it("pg_notify sink reaches a LISTENer with the envelope + payload", async () => {
    const g = `obx-${randomUUID().slice(0, 8)}`;
    const listener = postgres(DATABASE_URL, { max: 1 });
    const received: unknown[] = [];
    await listener.listen(EVENTS_CHANNEL, (msg) => received.push(JSON.parse(msg)));

    await seedEvents(g, 2);
    await dispatchOutbox(db, { sinks: [pgNotifySink(db)] });

    await new Promise((resolve) => setTimeout(resolve, 500)); // notification latency
    await listener.end();
    const mine = (received as Array<{ galaxyId?: string; eventType?: string; payload?: { i: number } }>).filter(
      (m) => m.galaxyId === g
    );
    expect(mine).toHaveLength(2);
    expect(mine[0]).toMatchObject({ eventType: "TestEvent", payload: { i: 0 } });
  });
});
