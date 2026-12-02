/**
 * Live events — S2 leg 4: the pg replacement for Firestore onSnapshot.
 *
 * Comms-hub v0.3 leg 2b (v0.2 §3.6): ONE underlying `live.events` WS
 * subscription per app, multiplexed to every consumer. Before this, five
 * screens/contexts each opened their own (feed tail, corp lane, profile
 * refetch, combat toast, corp browse) against a server cap of 20 per uid per
 * instance — a second device or a reconnect storm ate the budget. The API
 * is unchanged: `subscribeLiveEvents(onEvent)` returns an unsubscribe.
 *
 * The server binds the stream to the player's ENROLLMENT at connect
 * (galaxy + player id), so a consumer that knows the galaxy passes it: a
 * subscribe for a different galaxy than the open stream restarts the stream.
 * The last unsubscribe closes it (the lazy WS then idles out).
 */
import { trpc } from "./trpc";

export interface LiveEvent {
  id: number;
  eventType: string;
  private: boolean;
  payload: any;
  at: string;
}

type Consumer = { onEvent: (event: LiveEvent) => void; onError?: (err: unknown) => void };

const consumers = new Set<Consumer>();
let stream: { unsubscribe(): void } | null = null;
let streamGalaxyId: string | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = 2_000;
const RETRY_MAX_MS = 60_000;

function closeStream(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  stream?.unsubscribe();
  stream = null;
}

function openStream(galaxyId: string | null): void {
  closeStream();
  streamGalaxyId = galaxyId;
  const mine = trpc.live.events.subscribe(undefined, {
    onData: (event: unknown) => {
      retryDelayMs = 2_000;
      for (const c of consumers) {
        try {
          c.onEvent(event as LiveEvent);
        } catch (err) {
          console.error("live consumer threw:", err);
        }
      }
    },
    onError: (err: unknown) => {
      for (const c of consumers) c.onError?.(err);
      // The transport reconnects on its own; a SERVER-ended stream (revoke,
      // instance recycle) does not. Re-arm with backoff while anyone listens.
      if (stream === mine) {
        stream = null;
        if (consumers.size > 0 && !retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (consumers.size > 0 && !stream) openStream(streamGalaxyId);
          }, retryDelayMs);
          retryDelayMs = Math.min(RETRY_MAX_MS, retryDelayMs * 2);
        }
      }
    },
  });
  stream = mine;
}

/**
 * Subscribe to the player's live stream. Returns the unsubscribe fn.
 * `galaxyId`: the enrollment this consumer expects — the stream is
 * (re)opened for it if the open one belongs to another galaxy.
 */
export function subscribeLiveEvents(
  onEvent: (event: LiveEvent) => void,
  onError?: (err: unknown) => void,
  opts: { galaxyId?: string | null } = {}
): () => void {
  const consumer: Consumer = onError ? { onEvent, onError } : { onEvent };
  consumers.add(consumer);
  const wanted = opts.galaxyId ?? null;
  if (!stream) openStream(wanted ?? streamGalaxyId);
  else if (wanted && streamGalaxyId && wanted !== streamGalaxyId) openStream(wanted);
  else if (wanted && !streamGalaxyId) streamGalaxyId = wanted;
  return () => {
    consumers.delete(consumer);
    if (consumers.size === 0) {
      closeStream();
      streamGalaxyId = null;
    }
  };
}

/** Test/diagnostic seam: how many consumers share the one stream. */
export function liveConsumerCount(): number {
  return consumers.size;
}

/**
 * Presence deltas (meta-social §2): identity-free dirty-sector pings.
 * On a ping for your sector, refetch live.presence — the query applies
 * the cloak/landed visibility rules, so nothing leaks through the stream.
 * Its own channel, its own (single) consumer today: NavScreen.
 */
export function subscribePresenceDirty(
  onDirty: (delta: { sectorNumber: number; at: string }) => void,
  onError?: (err: unknown) => void
): () => void {
  const subscription = trpc.live.presenceStream.subscribe(undefined, {
    onData: (delta: unknown) => onDirty(delta as { sectorNumber: number; at: string }),
    onError: (err: unknown) => onError?.(err),
  });
  return () => subscription.unsubscribe();
}
