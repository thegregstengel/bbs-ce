/**
 * S1.6 — outbox dispatcher. Every domain mutation has been writing events
 * to outbox_events all along (transactional with the mutation, per plan);
 * this is the loop that finally consumes them: claim a batch with
 * FOR UPDATE SKIP LOCKED (safe under concurrent dispatchers), deliver to
 * every sink, mark processed. At-least-once delivery: a sink error leaves
 * the batch unmarked for retry, so sinks must tolerate duplicates.
 *
 * Launch sink: pg_notify on channel `bbs_events` — the S2 real-time layer
 * (game WS) and the S1.7 config-reload listener consume the same mechanism.
 * BigQuery export batches ride `exported_at` separately (S2+).
 */
import { asc, isNull, sql as dsql } from "drizzle-orm";
import { outboxEvents, type Db } from "@bbs/db";

export interface OutboxEvent {
  id: number;
  galaxyId: string | null;
  playerId: string | null;
  eventType: string;
  payload: unknown;
  createdAt: Date;
}

export interface OutboxSink {
  name: string;
  deliver(events: OutboxEvent[]): Promise<void>;
}

export const EVENTS_CHANNEL = "bbs_events";
/** pg_notify hard cap is 8000 bytes; leave headroom for the envelope. */
const NOTIFY_PAYLOAD_LIMIT = 7_000;

/**
 * NOTIFY sink: one notification per event. Envelope always fits; the event
 * payload rides along only when small — bulky consumers refetch by id.
 */
export function pgNotifySink(db: Db): OutboxSink {
  return {
    name: "pg_notify",
    async deliver(events) {
      for (const event of events) {
        const envelope: Record<string, unknown> = {
          id: event.id,
          galaxyId: event.galaxyId,
          playerId: event.playerId,
          eventType: event.eventType,
        };
        const withPayload = JSON.stringify({ ...envelope, payload: event.payload });
        const message = withPayload.length <= NOTIFY_PAYLOAD_LIMIT ? withPayload : JSON.stringify(envelope);
        await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${message})`);
      }
    },
  };
}

export interface DispatchResult {
  claimed: number;
  dispatched: number;
}

/** One dispatch pass. Call in a loop (the worker) or directly (tests). */
export async function dispatchOutbox(
  db: Db,
  input: { sinks: OutboxSink[]; batchSize?: number; now?: Date }
): Promise<DispatchResult> {
  const now = input.now ?? new Date();
  const batchSize = input.batchSize ?? 200;
  return db.transaction(async (tx) => {
    const batch = await tx
      .select()
      .from(outboxEvents)
      .where(isNull(outboxEvents.processedAt))
      .orderBy(asc(outboxEvents.id))
      .limit(batchSize)
      .for("update", { skipLocked: true });
    if (batch.length === 0) return { claimed: 0, dispatched: 0 };

    const events: OutboxEvent[] = batch.map((row) => ({
      id: row.id,
      galaxyId: row.galaxyId,
      playerId: row.playerId,
      eventType: row.eventType,
      payload: row.payload,
      createdAt: row.createdAt,
    }));
    for (const sink of input.sinks) {
      await sink.deliver(events); // a throw aborts the tx → batch stays unclaimed → retry
    }
    await tx
      .update(outboxEvents)
      .set({ processedAt: now })
      .where(dsql`${outboxEvents.id} in ${dsql.raw(`(${batch.map((r) => r.id).join(",")})`)}`);
    return { claimed: batch.length, dispatched: batch.length };
  });
}

/**
 * Resident dispatcher loop for the worker: poll every `intervalMs`, drain
 * fully when busy, never overlap passes. Returns a stop function.
 */
export function startOutboxDispatcher(
  db: Db,
  input: { sinks: OutboxSink[]; intervalMs?: number; onError?: (err: unknown) => void; onDispatch?: (r: DispatchResult) => void }
): () => void {
  const intervalMs = input.intervalMs ?? 2_000;
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      let result: DispatchResult;
      do {
        result = await dispatchOutbox(db, { sinks: input.sinks });
        if (result.dispatched > 0) input.onDispatch?.(result);
      } while (result.dispatched > 0 && !stopped); // drain the backlog
    } catch (err) {
      input.onError?.(err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
