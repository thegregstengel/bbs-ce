/**
 * S2 leg 4 — the live-event bus. One LISTEN connection on the outbox
 * dispatcher's `bbs_events` channel (S1.6 pg_notify sink) fans out to every
 * WS subscriber in this process through a plain EventEmitter. Tests emit on
 * the bus directly; production wires startEventBus at boot.
 */
import { EventEmitter } from "node:events";
import { sql as dsql } from "drizzle-orm";
import postgres from "postgres";
import { EVENTS_CHANNEL } from "@bbs/jobs";
import { FEED_REACTION_LIVE_EVENT, FEED_ITEM_DELETED_LIVE_EVENT, FEED_ITEM_DELETED_MAX_IDS } from "@bbs/domain";

/** The pg_notify envelope (payload rides along only when it fit the 8k cap). */
export interface LiveEvent {
  id: number;
  galaxyId: string | null;
  playerId: string | null;
  eventType: string;
  payload?: unknown;
}

/** Module-global on purpose: one bus per process, shared by all subscriptions. */
export const eventBus = new EventEmitter();
// Every WS subscriber adds a listener; the default cap of 10 would warn at a
// dozen concurrent players.
eventBus.setMaxListeners(0);

export function emitLiveEvent(event: LiveEvent): void {
  eventBus.emit("event", event);
}

/**
 * Reaction deltas (meta-social §4) ride the EXISTING `bbs_events` channel as
 * a synthetic envelope with no backing outbox row.
 *
 * Same reasoning as presence: a reaction is not a story, and outbox rows ARE
 * feed rows — persisting one per tap would put "somebody tapped 👍" into the
 * dispatcher, the BigQuery export and the away recap. So the notify carries
 * the freshly-aggregated counts, live.ts allowlists the type, and the client
 * patches the matching item's counts instead of prepending anything. Nothing
 * is stored, so nothing has to be pruned; a dropped notification costs one
 * stale count until the next hydrate.
 *
 * `playerId` on the envelope stays NULL (this is galaxy-wide news about a
 * public-lane row); the ACTOR rides in the payload so the client can ignore
 * the echo of its own toggle, which it already applied from the mutation.
 */
export interface FeedReactionDelta {
  galaxyId: string;
  eventId: number;
  /** Who toggled — the echo-suppression key, never a rendering input. */
  actorPlayerId: string;
  reactions: Record<string, number>;
}

export async function notifyFeedReaction(
  db: { execute(query: unknown): Promise<unknown> },
  delta: FeedReactionDelta
): Promise<void> {
  const envelope: LiveEvent = {
    // id 0 = "no outbox row backs this"; the client keys off eventType.
    id: 0,
    galaxyId: delta.galaxyId,
    playerId: null,
    eventType: FEED_REACTION_LIVE_EVENT,
    payload: { eventId: delta.eventId, actorPlayerId: delta.actorPlayerId, reactions: delta.reactions },
  };
  await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
}

/**
 * Instant corp chat (comms-hub v0.3 leg 3, v0.2 §2.3): the SAME
 * CorpMessagePosted envelope the outbox dispatcher will send ~2s later,
 * pushed the moment the row commits. `playerId` null + `payload.corpId` is
 * the corp lane — the live router hands it to current members only. The
 * client dedupes on `payload.messageId`, so the dispatcher's copy is a no-op.
 */
export async function notifyCorpMessage(
  db: { execute(query: unknown): Promise<unknown> },
  input: { galaxyId: string; payload: { corpId: string; messageId: number } & Record<string, unknown> }
): Promise<void> {
  const envelope: LiveEvent = { id: 0, galaxyId: input.galaxyId, playerId: null, eventType: "CorpMessagePosted", payload: input.payload };
  await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
}

/**
 * Galaxy post (comms-hub v0.3 leg 4): public lane, NO corpId key (the live
 * filter would corp-scope it), not an outbox row. `mentionedPlayerIds`
 * lets each client decide "mentions me" without a round trip.
 */
export const GALAXY_MESSAGE_LIVE_EVENT = "GalaxyMessagePosted";

export async function notifyGalaxyMessage(
  db: { execute(query: unknown): Promise<unknown> },
  input: { galaxyId: string; payload: { messageId: number } & Record<string, unknown> }
): Promise<void> {
  const envelope: LiveEvent = { id: 0, galaxyId: input.galaxyId, playerId: null, eventType: GALAXY_MESSAGE_LIVE_EVENT, payload: input.payload };
  await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
}

/**
 * Hail (comms-hub v0.3 leg 5): PRIVATE lane — `playerId` is the recipient,
 * so the live router's own filter is the scope; emitted once per
 * participant who may see it. Not an outbox row.
 */
export const HAIL_MESSAGE_LIVE_EVENT = "HailMessagePosted";

export async function notifyHailMessage(
  db: { execute(query: unknown): Promise<unknown> },
  input: { galaxyId: string; playerId: string; payload: { hailId: number; id: number } & Record<string, unknown> }
): Promise<void> {
  const envelope: LiveEvent = { id: 0, galaxyId: input.galaxyId, playerId: input.playerId, eventType: HAIL_MESSAGE_LIVE_EVENT, payload: input.payload };
  await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
}

/**
 * Moderation hide → live removal (comms-hub v0.3 leg 6, S10). A Galaxy post
 * vanishes on the public lane; a hail vanishes on both participants' private
 * lanes. Ids only — a hidden body never rides the wire again.
 */
export const GALAXY_MESSAGE_HIDDEN_LIVE_EVENT = "GalaxyMessageHidden";
export const HAIL_MESSAGE_HIDDEN_LIVE_EVENT = "HailMessageHidden";

export async function notifyGalaxyMessageHidden(db: { execute(query: unknown): Promise<unknown> }, input: { galaxyId: string; messageId: number }): Promise<void> {
  const envelope: LiveEvent = { id: 0, galaxyId: input.galaxyId, playerId: null, eventType: GALAXY_MESSAGE_HIDDEN_LIVE_EVENT, payload: { messageId: input.messageId } };
  await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
}

export async function notifyHailMessageHidden(
  db: { execute(query: unknown): Promise<unknown> },
  input: { galaxyId: string; playerIds: string[]; hailId: number; messageId: number }
): Promise<void> {
  for (const playerId of input.playerIds) {
    const envelope: LiveEvent = { id: 0, galaxyId: input.galaxyId, playerId, eventType: HAIL_MESSAGE_HIDDEN_LIVE_EVENT, payload: { hailId: input.hailId, messageId: input.messageId } };
    await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
  }
}

/**
 * Feed delete → live removal (comms-hub v0.3 leg 2). Public-lane synthetic
 * envelope, no outbox row (a row announcing a deleted row is what we are
 * removing). Ids over FEED_ITEM_DELETED_MAX_IDS collapse to `refetch: true`
 * and the client re-hydrates instead.
 */
export async function notifyFeedItemsDeleted(
  db: { execute(query: unknown): Promise<unknown> },
  input: { galaxyId: string; eventIds: number[] }
): Promise<void> {
  const payload =
    input.eventIds.length > FEED_ITEM_DELETED_MAX_IDS ? { refetch: true } : { eventIds: input.eventIds };
  const envelope: LiveEvent = { id: 0, galaxyId: input.galaxyId, playerId: null, eventType: FEED_ITEM_DELETED_LIVE_EVENT, payload };
  await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(envelope)})`);
}

/**
 * Presence deltas (meta-social §2) ride their OWN channel — the spec says
 * enter/leave never writes feed rows, and outbox events ARE feed rows.
 * Deltas carry no identity (a dirty-sector ping); clients refetch
 * live.presence, which applies the cloak/landed visibility server-side,
 * so cloaked movement cannot leak through the delta stream.
 */
export const PRESENCE_CHANNEL = "bbs_presence";

export interface PresenceDelta {
  galaxyId: string;
  sectorNumber: number;
}

export function emitPresenceDeltaLocal(delta: PresenceDelta): void {
  eventBus.emit("presence", delta);
}

/** NOTIFY the presence channel — call with any Db/tx; delivers on commit. */
export async function notifyPresenceDirty(
  db: { execute(query: unknown): Promise<unknown> },
  delta: PresenceDelta
): Promise<void> {
  await db.execute(dsql`select pg_notify(${PRESENCE_CHANNEL}, ${JSON.stringify(delta)})`);
}

/**
 * Revocations (security review A11) — the channel that ENDS a stream.
 *
 * A WS subscription authenticates once, at connect, and then runs forever: the
 * playerProcedure middleware (ban check + token verification) is one call, not
 * one per event. A player banned mid-stream therefore kept receiving the
 * galaxy feed and their private lane indefinitely — past the ID token's own
 * hour, until the instance recycled.
 *
 * Rather than re-checking on a timer (a DB read per subscriber per interval,
 * and up to a full interval of leakage), revocation is EVENT driven on the
 * same pg_notify machinery `bbs_events` and `bbs_config` already ride. The
 * `bans` table carries an AFTER INSERT/UPDATE trigger (migration 0044) that
 * NOTIFYs this channel, so a ban written by ANY writer — the console, a job, a
 * DBA at a psql prompt — drops every live stream for that uid within a
 * round trip, on every instance at once.
 */
export const REVOCATIONS_CHANNEL = "bbs_revocations";

/** Who to disconnect. `uid` = Firebase account; `playerId` = one enrollment. */
export interface Revocation {
  uid?: string | null;
  playerId?: string | null;
}

export function emitRevocationLocal(revocation: Revocation): void {
  eventBus.emit("revoke", revocation);
}

/** NOTIFY the revocation channel — call with any Db/tx; delivers on commit. */
export async function notifyRevocation(
  db: { execute(query: unknown): Promise<unknown> },
  revocation: Revocation
): Promise<void> {
  await db.execute(dsql`select pg_notify(${REVOCATIONS_CHANNEL}, ${JSON.stringify(revocation)})`);
}

/** LISTEN bbs_events + bbs_presence + bbs_revocations and pump the bus. Returns an async stop fn. */
export function startEventBus(
  databaseUrl: string,
  opts: {
    onError?: (err: unknown) => void;
    /** Cloud SQL unix-socket dir (DB_SOCKET_PATH) — overrides the URL's TCP host. */
    socketPath?: string;
  } = {}
): () => Promise<void> {
  const connection = postgres(databaseUrl, {
    max: 1,
    onnotice: () => {},
    ...(opts.socketPath ? { host: opts.socketPath } : {}),
  });
  void connection
    .listen(EVENTS_CHANNEL, (message) => {
      try {
        emitLiveEvent(JSON.parse(message) as LiveEvent);
      } catch {
        /* malformed notification — drop it, the outbox row is still queryable */
      }
    })
    .catch((err) => opts.onError?.(err));
  void connection
    .listen(PRESENCE_CHANNEL, (message) => {
      try {
        emitPresenceDeltaLocal(JSON.parse(message) as PresenceDelta);
      } catch {
        /* dirty pings are best-effort — a dropped one costs a refetch */
      }
    })
    .catch((err) => opts.onError?.(err));
  void connection
    .listen(REVOCATIONS_CHANNEL, (message) => {
      try {
        emitRevocationLocal(JSON.parse(message) as Revocation);
      } catch {
        /* a malformed revocation must not take the listener down */
      }
    })
    .catch((err) => opts.onError?.(err));
  return async () => {
    await connection.end();
  };
}
