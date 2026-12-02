/**
 * Live router — S2 leg 4 + meta-social §2. The event subscription doubles
 * as the presence session: a presence_sessions row lives exactly as long as
 * the stream (heartbeat-refreshed for multi-instance safety; dead-instance
 * leftovers sweep on the tick). live.presence answers "who's HERE and
 * CONNECTED" — a social surface, never a targeting feed (sectorView.players
 * keeps the combat rules).
 */
import { on } from "node:events";
import { TRPCError } from "@trpc/server";
import { and, eq, gt, isNull, ne, or, sql as dsql } from "drizzle-orm";
import { players, presenceSessions, ships } from "@bbs/db";
import { router } from "@bbs/contracts";
import { FEED_ITEM_DELETED_LIVE_EVENT, FEED_REACTION_LIVE_EVENT, RECAP_EVENT_TYPES, decorateHandle, planetLocationOf, seesThroughCloaks } from "@bbs/domain";
import { heldInsigniaFor } from "@bbs/jobs";
import { GALAXY_MESSAGE_HIDDEN_LIVE_EVENT, GALAXY_MESSAGE_LIVE_EVENT, HAIL_MESSAGE_HIDDEN_LIVE_EVENT, HAIL_MESSAGE_LIVE_EVENT } from "../live.js";
import { playerProcedure } from "./player.js";
import { normalizeTech } from "../repos/ship.js";
import { getActiveEnrollment } from "../repos/players.js";
import { redactPlanetLocations } from "../repos/planetPrivacy.js";
import { getShipCatalog } from "../repos/config.js";
import { eventBus, notifyPresenceDirty, type LiveEvent, type PresenceDelta, type Revocation } from "../live.js";

const HEARTBEAT_MS = 60_000;
/**
 * How long a subscription may trust its cached view of the player's corp /
 * sector before re-reading it (security review A11b + A12).
 *
 * Both are SECURITY boundaries that used to be frozen at subscribe time and
 * delegated to the client re-arming: an ex-member's socket kept streaming the
 * corp lane, and a stale sector let presence pings leak. The re-read is lazy —
 * it fires only when a corp-lane event or an out-of-sector ping actually
 * arrives and the cache has gone stale — so a quiet stream costs nothing and
 * a busy one costs at most one keyed row read per subscriber per window.
 */
const SCOPE_REVALIDATE_MS = 10_000;

/**
 * Concurrent live subscriptions one ACCOUNT may hold on this instance
 * (security review A20). Each one pins an event-bus listener and, for
 * live.events, a 60s interval doing a DB write — thousands of them exhaust a
 * 512Mi/1cpu Cloud Run instance cheaply.
 *
 * Sized off what the real client opens: the mobile app holds four live.events
 * subscriptions (combat listener, feed, corp context, profile context) plus a
 * presenceStream that re-arms on every sector change, so ~5 steady-state and
 * a transient sixth during the re-arm. 20 leaves room for three signed-in
 * devices at once and still bounds the abuse case by two orders of magnitude.
 */
export const MAX_SUBSCRIPTIONS_PER_UID = 20;
const openSubscriptions = new Map<string, number>();

function claimSubscriptionSlot(uid: string): void {
  const held = openSubscriptions.get(uid) ?? 0;
  if (held >= MAX_SUBSCRIPTIONS_PER_UID) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many open live connections for this account. Close a window and try again.",
    });
  }
  openSubscriptions.set(uid, held + 1);
}

function releaseSubscriptionSlot(uid: string): void {
  const held = (openSubscriptions.get(uid) ?? 1) - 1;
  if (held <= 0) openSubscriptions.delete(uid);
  else openSubscriptions.set(uid, held);
}

/**
 * live.events streams per PLAYER on this instance. The presence_sessions row
 * is keyed by player, but one player routinely holds several streams (the
 * mobile app opens four, and a second device adds more) — so closing ONE
 * must not delete the row out from under the others. Only the last stream
 * for a player on this process tears presence down.
 */
const presenceRefs = new Map<string, number>();

function holdPresence(playerId: string): void {
  presenceRefs.set(playerId, (presenceRefs.get(playerId) ?? 0) + 1);
}

/** Drop one reference; true when this was the last stream for the player here. */
function releasePresence(playerId: string): boolean {
  const held = (presenceRefs.get(playerId) ?? 1) - 1;
  if (held <= 0) {
    presenceRefs.delete(playerId);
    return true;
  }
  presenceRefs.set(playerId, held);
  return false;
}

/** Test/ops visibility into the per-player presence stream tally. */
export function presenceRefCount(playerId: string): number {
  return presenceRefs.get(playerId) ?? 0;
}

/** Test/ops visibility into the per-uid subscription tally. */
export function openSubscriptionCount(uid: string): number {
  return openSubscriptions.get(uid) ?? 0;
}

/**
 * Arm the kill switch for one subscription (security review A11).
 *
 * Subscriptions run their auth middleware exactly once, so a ban landing
 * mid-stream never reached them. The `bans` trigger (migration 0044) NOTIFYs
 * `bbs_revocations`; the process-wide bus fans that out here, and the combined
 * signal tears the generator's `on()` iterator down immediately.
 */
function armRevocation(uid: string, playerId: string | null, signal: AbortSignal | undefined) {
  const revoked = new AbortController();
  const onRevoke = (raw: unknown) => {
    const r = raw as Revocation;
    if ((r?.uid && r.uid === uid) || (r?.playerId && playerId && r.playerId === playerId)) revoked.abort();
  };
  eventBus.on("revoke", onRevoke);
  return {
    streamSignal: signal ? AbortSignal.any([signal, revoked.signal]) : revoked.signal,
    wasRevoked: () => revoked.signal.aborted,
    release: () => eventBus.off("revoke", onRevoke),
  };
}

const revokedError = () =>
  new TRPCError({ code: "FORBIDDEN", message: "This account is no longer permitted to stream live events" });
/**
 * Non-corp-lane WS allowlist: the curated feed set + private away-relevant
 * types (one copy — domain). The outbox is the ENGINE bus; without this,
 * every TradeExecuted/PlayerMoved engine event reaches FeedScreen's live
 * tail and renders as noise. Corp-lane events (payload.corpId) bypass the
 * list — chat/roster deltas are their own channel (CorporationContext).
 */
const LIVE_STORY_TYPES: ReadonlySet<string> = new Set<string>([
  ...RECAP_EVENT_TYPES,
  // Not a story and not an outbox row — the reaction-count delta (see
  // live.ts's notifyFeedReaction). It is allowlisted HERE rather than added
  // to the domain lists on purpose: RECAP_EVENT_TYPES also drives the away
  // recap and the describeEvent guardrail, and "somebody tapped 👍" belongs
  // in neither. The client patches counts on the matching item.
  FEED_REACTION_LIVE_EVENT,
  // Same shape, opposite direction: "these ids are gone" (admin feed deletes).
  FEED_ITEM_DELETED_LIVE_EVENT,
  // Galaxy posts: chatter on the public lane, never an outbox story.
  GALAXY_MESSAGE_LIVE_EVENT,
  // Hails: private lane, addressed per participant.
  HAIL_MESSAGE_LIVE_EVENT,
  // Moderation hides: "this id is gone" on the lane the message rode.
  GALAXY_MESSAGE_HIDDEN_LIVE_EVENT,
  HAIL_MESSAGE_HIDDEN_LIVE_EVENT,
]);
/** A session whose heartbeat is older than this is dead (instance crash). */
export const PRESENCE_TTL_MS = 5 * 60_000;

export const liveRouter = router({
  events: playerProcedure.subscription(async function* ({ ctx, signal }) {
    // Claimed FIRST — before any DB work — so the cap is what stops a flood,
    // not the queries the flood would otherwise run. Released in the finally
    // that closes the whole generator, so no path can leak a slot.
    claimSubscriptionSlot(ctx.auth.uid);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let revocation: ReturnType<typeof armRevocation> | undefined;
    // Hoisted for the finally: presence must be torn down even when the stream
    // ends on an abort rather than a clean return.
    let galaxyId = "";
    let playerId = "";
    let presenceHeld = false;
    try {
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
      galaxyId = enrollment.player.galaxyId;
      playerId = enrollment.player.id;
      // corpId is a SECURITY boundary, not a display value: it decides who reads
      // a corp's chat and MOTD. It used to be frozen at subscribe time with the
      // client trusted to re-arm — so a spy could join a rival corp, subscribe,
      // leave, and keep reading. Revalidated lazily below (A11b).
      let currentCorpId = enrollment.player.corpId;
      let corpCheckedAt = Date.now();

      revocation = armRevocation(ctx.auth.uid, playerId, signal);

      // Presence begins with the stream (spec §2: presence = connected).
      // Referenced BEFORE the write so a sibling stream closing concurrently
      // sees this one and leaves the row alone.
      holdPresence(playerId);
      presenceHeld = true;
      const touchPresence = () =>
        ctx.db
          .insert(presenceSessions)
          .values({ playerId, galaxyId })
          .onConflictDoUpdate({ target: presenceSessions.playerId, set: { lastSeenAt: new Date() } });
      await touchPresence();
      await notifyPresenceDirty(ctx.db, { galaxyId, sectorNumber: enrollment.player.sectorNumber }).catch(() => {});
      // The heartbeat is an UPSERT, not an UPDATE: another instance (the
      // player's other device) may have deleted the row when ITS last stream
      // closed — a bare UPDATE would then match nothing forever while this
      // stream is still connected.
      heartbeat = setInterval(() => {
        void touchPresence().catch(() => {});
      }, HEARTBEAT_MS);

      for await (const [raw] of on(eventBus, "event", { signal: revocation.streamSignal })) {
        const event = raw as LiveEvent;
        if (event.galaxyId !== galaxyId) continue;
        if (event.playerId !== null && event.playerId !== playerId) continue;
        // Corp lane: events stamped with payload.corpId reach only that corp's members.
        const corpScope = (event.payload as { corpId?: string } | undefined)?.corpId;
        // A PRIVATE corp-stamped row addressed to this player is their own
        // notice (joined / left / kicked / made leader) — it passes regardless
        // of current membership, or the kicked player would be the one person
        // never told. Crewmates learn roster changes from the public-lane
        // CorpRosterChanged signal instead.
        const ownCorpNotice = corpScope !== undefined && event.playerId === playerId;
        if (corpScope !== undefined && !ownCorpNotice) {
          // Re-read membership from the row before handing over corp traffic —
          // lazily, and only while corp events are actually flowing. Closes
          // both directions: a kicked member stops reading, a new member
          // starts, within SCOPE_REVALIDATE_MS and without a client re-arm.
          if (Date.now() - corpCheckedAt > SCOPE_REVALIDATE_MS) {
            const [row] = await ctx.db
              .select({ corpId: players.corpId })
              .from(players)
              .where(eq(players.id, playerId))
              .limit(1);
            currentCorpId = row?.corpId ?? null;
            corpCheckedAt = Date.now();
          }
          if (corpScope !== currentCorpId) continue;
        } else if (!ownCorpNotice && !LIVE_STORY_TYPES.has(event.eventType)) {
          // Engine bus traffic — never client-facing over the WS.
          continue;
        }
        // Hidden planet locations (#338): the same gate the feed hydrate
        // runs. Only planet stories pay for it (rare); everything else is a
        // pure in-memory check.
        let payload: unknown = event.payload ?? null;
        if (planetLocationOf(event.eventType, payload) !== null) {
          const [gated] = await redactPlanetLocations(ctx.db, playerId, [{ eventType: event.eventType, playerId: event.playerId, payload }]);
          payload = gated!.payload;
        }
        yield {
          id: event.id,
          eventType: event.eventType,
          private: event.playerId !== null,
          payload,
          at: new Date().toISOString(),
        };
      }
    } catch (err) {
      // The only abort we translate is ours: a ban must read as FORBIDDEN,
      // not as a transport hiccup the client would silently retry.
      if (revocation?.wasRevoked()) throw revokedError();
      throw err;
    } finally {
      revocation?.release();
      releaseSubscriptionSlot(ctx.auth.uid);
      if (heartbeat) clearInterval(heartbeat);
      // Presence ends with the stream; the sector may have changed since connect.
      // Only the LAST stream for this player on this instance ends presence;
      // sibling streams (same device's other consumers) keep it alive.
      if (presenceHeld && releasePresence(playerId)) {
        try {
          const [row] = await ctx.db
            .select({ sectorNumber: players.sectorNumber })
            .from(players)
            .where(eq(players.id, playerId))
            .limit(1);
          // Re-checked after the await: a new stream may have opened meanwhile.
          if (presenceRefCount(playerId) === 0) {
            await ctx.db.delete(presenceSessions).where(eq(presenceSessions.playerId, playerId));
            if (row) await notifyPresenceDirty(ctx.db, { galaxyId, sectorNumber: row.sectorNumber });
          }
        } catch {
          /* the stale sweep collects what a dying instance leaves behind */
        }
      }
    }
  }),

  /**
   * Presence deltas (spec §2: WS only, never feed rows). Identity-free
   * dirty-sector pings — refetch live.presence to learn who; the query
   * applies cloak/landed visibility so the stream can't leak movement.
   *
   * Security review A12: the galaxy filter was the ONLY filter, which made
   * this a galaxy-wide traffic map. Identity never leaked, but existence and
   * timing did — two pings in one commit are a from→to vector, and a ping with
   * no matching presence change is a cloaked ship arriving. It is now scoped
   * to the subscriber's OWN sector, which is all the client has ever used
   * (NavScreen drops every other delta and re-subscribes when it moves).
   */
  presenceStream: playerProcedure.subscription(async function* ({ ctx, signal }) {
    claimSubscriptionSlot(ctx.auth.uid);
    let revocation: ReturnType<typeof armRevocation> | undefined;
    try {
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
      const { galaxyId, id: playerId } = enrollment.player;
      let currentSector = enrollment.player.sectorNumber;
      let sectorCheckedAt = Date.now();

      revocation = armRevocation(ctx.auth.uid, playerId, signal);
      for await (const [raw] of on(eventBus, "presence", { signal: revocation.streamSignal })) {
        const delta = raw as PresenceDelta;
        if (delta.galaxyId !== galaxyId) continue;
        // A ping for somewhere else may just mean WE moved — re-read the
        // location, at most once per window, before dropping it.
        if (delta.sectorNumber !== currentSector && Date.now() - sectorCheckedAt > SCOPE_REVALIDATE_MS) {
          const [row] = await ctx.db
            .select({ sectorNumber: players.sectorNumber })
            .from(players)
            .where(eq(players.id, playerId))
            .limit(1);
          if (row) currentSector = row.sectorNumber;
          sectorCheckedAt = Date.now();
        }
        if (delta.sectorNumber !== currentSector) continue;
        yield { sectorNumber: delta.sectorNumber, at: new Date().toISOString() };
      }
    } catch (err) {
      if (revocation?.wasRevoked()) throw revokedError();
      throw err;
    } finally {
      revocation?.release();
      releaseSubscriptionSlot(ctx.auth.uid);
    }
  }),

  /**
   * Who's here AND connected (spec §2). Landed ships are absent (landing
   * protection already hides them); cloaked ships are absent below StarNav 4
   * and badged at 4+ — the one visibility truth, mirrored from the nav view.
   * hideNameInFeed does NOT hide presence: you are seeable where you fly.
   */
  presence: playerProcedure.query(async ({ ctx }) => {
    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
    const viewer = enrollment.player;
    const [viewerShip] = await ctx.db
      .select({ upgrades: ships.upgrades, classKey: ships.classKey })
      .from(ships)
      .where(and(eq(ships.playerId, viewer.id), eq(ships.active, true)))
      .limit(1);
    // One visibility truth (mirrors the nav view): StarNav 4+, where the
    // patrol line's sensor_edge signature ability counts as +1.
    const viewerCatalog = await getShipCatalog(ctx.db, viewer.galaxyId);
    const seesCloaked = seesThroughCloaks(
      normalizeTech(viewerShip?.upgrades).starNav.level ?? 0,
      viewerCatalog.classes.find((c) => c.key === viewerShip?.classKey)
    );
    const now = new Date();
    const freshAfter = new Date(now.getTime() - PRESENCE_TTL_MS);

    const rows = await ctx.db
      .select({ id: players.id, handle: players.handle, cloakedUntil: players.cloakedUntil })
      .from(players)
      .innerJoin(presenceSessions, eq(presenceSessions.playerId, players.id))
      .innerJoin(ships, and(eq(ships.playerId, players.id), eq(ships.active, true)))
      .where(
        and(
          eq(players.galaxyId, viewer.galaxyId),
          eq(players.sectorNumber, viewer.sectorNumber),
          isNull(players.leftAt),
          ne(players.id, viewer.id),
          gt(presenceSessions.lastSeenAt, freshAfter),
          isNull(ships.landedOnPlanet), // landed = absent (spec §2)
          seesCloaked
            ? undefined
            : or(isNull(players.cloakedUntil), dsql`${players.cloakedUntil} < now()`)
        )
      );

    // Season insignia decorate the presence list (shipPrefix + epithet) —
    // "the skin is wherever other players read your name."
    const held = await heldInsigniaFor(ctx.db, rows.map((r: (typeof rows)[number]) => r.id));
    return {
      sectorNumber: viewer.sectorNumber,
      players: rows.map((r: (typeof rows)[number]) => ({
        playerId: r.id,
        handle: r.handle,
        epithet: held.get(r.id)?.epithet ?? null,
        shipPrefix: held.get(r.id)?.shipPrefix ?? null,
        decoratedHandle: decorateHandle(r.handle, held.get(r.id)),
        cloaked: !!(r.cloakedUntil && r.cloakedUntil > now),
      })),
    };
  }),
});
