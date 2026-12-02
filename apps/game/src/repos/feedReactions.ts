/**
 * Feed reactions — the five-emoji chip row v1 had and 2.0 shipped headless
 * (meta-social spec §4 ruled "keep v1's five, per-player dedup"; the client's
 * REACTION_TYPES, chip row and styles have been sitting in FeedScreen since
 * the port with nothing behind them).
 *
 * Two rules carry the whole design:
 *
 *   1. **You may only react to what you can see.** The subject is an
 *      `outbox_events` row, and the exact visibility predicate the feed
 *      hydrate uses — same galaxy, a curated FEED_EVENT_TYPE, and either the
 *      public lane (playerId null) or MY private lane — is re-run inside the
 *      toggle. A private row belonging to someone else 404s; it is never
 *      merely un-rendered.
 *   2. **Dedup is per (event, player, type).** The unique index owns it, so
 *      the double-tap race resolves in the DB rather than in a read-modify-
 *      write we would have to lock. Insert-on-conflict-do-nothing tells us
 *      which way the toggle went without a prior SELECT.
 *
 * Counts are aggregated, never denormalized onto the event: the outbox row is
 * an immutable record of something that happened, and mutating its payload to
 * carry a tally would make it lie to every consumer downstream of the feed.
 */
import { and, eq, inArray, isNull, or, sql as dsql } from "drizzle-orm";
import { feedReactions, outboxEvents, type Db } from "@bbs/db";
import { FEED_EVENT_TYPES, isFeedReactionType, type FeedReactionType } from "@bbs/domain";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class FeedReactionError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "NO_SUCH_EVENT" | "BAD_REACTION",
    message: string
  ) {
    super(message);
    this.name = "FeedReactionError";
  }
}

/** `{ great: 3, upvote: 1 }` — only non-zero types appear (v1's shape). */
export type ReactionCounts = Record<string, number>;

export interface ReactionsForEvent {
  reactions: ReactionCounts;
  myReactions: string[];
}

/**
 * Reaction counts + the viewer's own set for a page of feed events, in two
 * grouped reads regardless of page size. Returns an empty map for an empty
 * page so both feed paths can call it unconditionally.
 */
export async function reactionsForEvents(
  db: Db | Tx,
  input: { eventIds: number[]; viewerPlayerId: string }
): Promise<Map<number, ReactionsForEvent>> {
  const out = new Map<number, ReactionsForEvent>();
  if (input.eventIds.length === 0) return out;

  const totals = await db
    .select({
      eventId: feedReactions.eventId,
      reactionType: feedReactions.reactionType,
      n: dsql<number>`count(*)::int`,
    })
    .from(feedReactions)
    .where(inArray(feedReactions.eventId, input.eventIds))
    .groupBy(feedReactions.eventId, feedReactions.reactionType);

  const mine = await db
    .select({ eventId: feedReactions.eventId, reactionType: feedReactions.reactionType })
    .from(feedReactions)
    .where(and(inArray(feedReactions.eventId, input.eventIds), eq(feedReactions.playerId, input.viewerPlayerId)));

  const slot = (id: number): ReactionsForEvent => {
    let existing = out.get(id);
    if (!existing) {
      existing = { reactions: {}, myReactions: [] };
      out.set(id, existing);
    }
    return existing;
  };
  for (const row of totals as Array<{ eventId: number; reactionType: string; n: number }>) {
    slot(row.eventId).reactions[row.reactionType] = row.n;
  }
  for (const row of mine as Array<{ eventId: number; reactionType: string }>) {
    slot(row.eventId).myReactions.push(row.reactionType);
  }
  return out;
}

/** Counts for ONE event (the toggle's answer) — no viewer set needed. */
async function countsFor(tx: Tx, eventId: number): Promise<ReactionCounts> {
  const rows = await tx
    .select({ reactionType: feedReactions.reactionType, n: dsql<number>`count(*)::int` })
    .from(feedReactions)
    .where(eq(feedReactions.eventId, eventId))
    .groupBy(feedReactions.reactionType);
  const counts: ReactionCounts = {};
  for (const row of rows as Array<{ reactionType: string; n: number }>) counts[row.reactionType] = row.n;
  return counts;
}

export interface ToggledReaction {
  eventId: number;
  galaxyId: string;
  toggled: "on" | "off";
  reactions: ReactionCounts;
  myReactions: string[];
}

/**
 * Add or remove ONE reaction. Idempotent in the useful sense: the state after
 * the call is fully described by the returned `toggled`/`reactions` pair, so a
 * client that lost a response can just re-read rather than guess.
 */
export async function toggleFeedReaction(
  db: Db,
  input: { player: { id: string; galaxyId: string; leftAt: Date | null }; eventId: number; reactionType: string }
): Promise<ToggledReaction> {
  if (!isFeedReactionType(input.reactionType)) {
    throw new FeedReactionError("BAD_REACTION", "That is not a reaction");
  }
  const reactionType: FeedReactionType = input.reactionType;
  if (input.player.leftAt) throw new FeedReactionError("NOT_IN_GALAXY", "Not in an active season");

  return db.transaction(async (tx) => {
    // The visibility gate — the feed hydrate's predicate, re-run as authz.
    const [event] = await tx
      .select({ id: outboxEvents.id, galaxyId: outboxEvents.galaxyId })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.id, input.eventId),
          eq(outboxEvents.galaxyId, input.player.galaxyId),
          or(isNull(outboxEvents.playerId), eq(outboxEvents.playerId, input.player.id)),
          inArray(outboxEvents.eventType, [...FEED_EVENT_TYPES])
        )
      )
      .limit(1);
    if (!event) throw new FeedReactionError("NO_SUCH_EVENT", "No such story in your feed");

    // The unique index decides the race: an insert that touched nothing means
    // the reaction was already held, so this tap is the "off" half.
    const inserted = await tx
      .insert(feedReactions)
      .values({ eventId: event.id, playerId: input.player.id, reactionType })
      .onConflictDoNothing({
        target: [feedReactions.eventId, feedReactions.playerId, feedReactions.reactionType],
      })
      .returning({ id: feedReactions.id });

    let toggled: "on" | "off" = "on";
    if (inserted.length === 0) {
      toggled = "off";
      await tx
        .delete(feedReactions)
        .where(
          and(
            eq(feedReactions.eventId, event.id),
            eq(feedReactions.playerId, input.player.id),
            eq(feedReactions.reactionType, reactionType)
          )
        );
    }

    const reactions = await countsFor(tx, event.id);
    const mineRows = await tx
      .select({ reactionType: feedReactions.reactionType })
      .from(feedReactions)
      .where(and(eq(feedReactions.eventId, event.id), eq(feedReactions.playerId, input.player.id)));

    return {
      eventId: event.id,
      galaxyId: event.galaxyId ?? input.player.galaxyId,
      toggled,
      reactions,
      myReactions: (mineRows as Array<{ reactionType: string }>).map((r) => r.reactionType),
    };
  });
}
