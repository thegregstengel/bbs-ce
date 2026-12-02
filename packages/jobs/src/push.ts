/**
 * Outbound push — the DELIVERY half (gap inventory #42/#43).
 *
 * This is an OUTBOX SINK, not a parallel delivery mechanism. S1.6 already
 * built the thing that turns "something happened in the world" into "someone
 * downstream hears about it": a SKIP LOCKED batch claim, at-least-once
 * delivery, pluggable sinks. Push is one more sink beside `pg_notify`, so
 * every event that can push is an event that already exists, already has a
 * visibility lane, and already survives a dispatcher restart.
 *
 * The DECISION — should this buzz, whose phone, is it rate-limited — lives in
 * `@bbs/domain/push` and is pure. This file does the I/O: resolve recipients,
 * load prefs and presence, ask the domain, call the transport, keep the token
 * table honest.
 *
 * ─── THREE HARD RULES ────────────────────────────────────────────────────
 *
 * 1. IT SHIPS INERT. `deliver` reads the `push` config first and returns
 *    before touching another row unless an operator has written the literal
 *    `enabled: true`. On a shipped default the entire cost of this sink is
 *    one cached config read per 10 seconds.
 *
 * 2. IT NEVER THROWS. `dispatchOutbox` runs sinks INSIDE the claiming
 *    transaction and a throw aborts the batch — that is correct for a sink
 *    whose delivery must be retried, and catastrophic for one whose
 *    downstream is a third-party HTTP API. An FCM outage must not wedge the
 *    dispatcher, must not roll back the game tick that wrote the event, and
 *    must not stop `pg_notify` reaching the live clients. So every path here
 *    is wrapped, and the worst case is a logged error and zero pushes.
 *
 * 3. ITS WRITES ARE ITS OWN. Like `pgNotifySink`, this sink uses the outer
 *    `db` handle rather than the dispatcher's transaction. The send ledger
 *    therefore commits independently: if a later sink aborts the batch and
 *    the events are redelivered, the ledger row is still there and the
 *    coalescing window swallows the duplicate. At-least-once upstream
 *    becomes at-most-once-per-window downstream, which is the only sane
 *    contract for something that vibrates in a pocket.
 * ─────────────────────────────────────────────────────────────────────────
 */
import { and, eq, gt, inArray, isNull, lt, sql as dsql } from "drizzle-orm";
import {
  players,
  presenceSessions,
  pushSends,
  pushTokens,
  users,
  type Db,
} from "@bbs/db";
import {
  PUSH_EVENT_TYPES,
  decidePush,
  normalizePushPlatform,
  pushRuleFor,
  tokenFate,
  type PushConfig,
  type PushPlatform,
  type PushRecipientInput,
} from "@bbs/domain";
import { getPushConfig } from "./config.js";
import type { OutboxEvent, OutboxSink } from "./outbox.js";

// ---------------------------------------------------------------------------
// Transport seam
// ---------------------------------------------------------------------------

export interface PushMessage {
  token: string;
  /** Android and web take different FCM blocks; the transport branches here. */
  platform: PushPlatform;
  title: string;
  body: string;
  /** FCM `data` is string→string, always. */
  data: Record<string, string>;
  /** Android collapse key / webpush Topic: the OS replaces, not stacks. */
  collapseKey: string;
}

export interface PushDeliveryOutcome {
  token: string;
  ok: boolean;
  /** FCM v1 error code (`UNREGISTERED`, `UNAVAILABLE`, …) when it failed. */
  errorCode?: string | null;
}

/**
 * The one seam between this pipeline and Google. Injected so the whole
 * pipeline is testable with zero network — and so the credential lives in
 * the worker, where ADC is, instead of in a shared package.
 */
export interface PushTransport {
  name: string;
  send(messages: PushMessage[]): Promise<PushDeliveryOutcome[]>;
}

/** The default. Reports every message as delivered without leaving the process. */
export function noopTransport(): PushTransport {
  return {
    name: "noop",
    send: async (messages) => messages.map((m) => ({ token: m.token, ok: true })),
  };
}

// ---------------------------------------------------------------------------
// The sink
// ---------------------------------------------------------------------------

export interface PushSinkStats {
  /** Allowlisted events this pass considered. */
  considered: number;
  /** Distinct (event, recipient) decisions that said send. */
  decided: number;
  /** Individual device messages handed to the transport. */
  messages: number;
  delivered: number;
  pruned: number;
  /** Named skip reasons — the soak metric. See the runbook's G-gates. */
  skips: Record<string, number>;
}

export interface PushSinkOptions {
  transport?: PushTransport;
  /** Structured logger. One line per pass with work in it. */
  log?: (stats: PushSinkStats) => void;
  onError?: (err: unknown) => void;
  /** Injected clock (tests). */
  now?: () => Date;
  /** Config override (tests) — normally read from `game_config`. */
  config?: (db: Db, now: Date) => Promise<PushConfig>;
}

interface Recipient {
  playerId: string;
  userId: string;
}

/** The outbox payload as a plain object — anything else reads as empty. */
const payloadOf = (event: OutboxEvent): Record<string, unknown> =>
  event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};

/**
 * A placeholder used ONLY to ask `decidePush` why a public-lane event is
 * refused. The lane and allowlist checks run before any recipient state is
 * read, so these values can never influence the answer.
 */
const NO_RECIPIENT: PushRecipientInput = {
  userId: "",
  prefs: {},
  settings: {},
  presenceLastSeenAt: null,
  recentSends: [],
};

const emptyStats = (): PushSinkStats => ({ considered: 0, decided: 0, messages: 0, delivered: 0, pruned: 0, skips: {} });

/**
 * Push sink. Add it to `startOutboxDispatcher`'s `sinks` array; it is inert
 * until the `push` config row says otherwise.
 */
export function fcmSink(db: Db, options: PushSinkOptions = {}): OutboxSink {
  const transport = options.transport ?? noopTransport();
  const clock = options.now ?? (() => new Date());
  const loadConfig = options.config ?? getPushConfig;

  return {
    name: "fcm",
    async deliver(events) {
      try {
        const stats = await runPushPass(db, events, { transport, clock, loadConfig });
        if (stats && (stats.decided > 0 || stats.messages > 0)) options.log?.(stats);
      } catch (err) {
        // RULE 2. Swallow, always. A throw here would abort the dispatch
        // transaction and leave the batch for an infinite retry loop that
        // re-attempts the same failing FCM call forever.
        options.onError?.(err);
      }
    },
  };
}

/**
 * One pass. Exported for tests, which want the stats rather than a void.
 * Still never throws for reasons outside its control — but a programming
 * error in here WILL surface in tests, because `fcmSink` is the only thing
 * that swallows.
 */
export async function runPushPass(
  db: Db,
  events: readonly OutboxEvent[],
  deps: { transport: PushTransport; clock: () => Date; loadConfig: (db: Db, now: Date) => Promise<PushConfig> }
): Promise<PushSinkStats | null> {
  const now = deps.clock();
  const config = await deps.loadConfig(db, now);

  // RULE 1: the inert ship. Nothing below this line runs on a default config.
  if (!config.enabled) return null;

  const stats = emptyStats();
  const bump = (reason: string) => {
    stats.skips[reason] = (stats.skips[reason] ?? 0) + 1;
  };

  const candidates = events
    .filter((e) => PUSH_EVENT_TYPES.includes(e.eventType))
    .slice(0, config.maxEventsPerPass);
  if (candidates.length === 0) return null;
  stats.considered = candidates.length;

  // ── Resolve recipients ────────────────────────────────────────────────
  // Personal events name their recipient in `player_id`. Broadcast events
  // (the season clock, and nothing else) fan out across a galaxy — capped,
  // because a fan-out is the one shape in here that can get big, and gated on
  // the rule's LANE so that a public-lane row on a personal rule never costs
  // a galaxy-wide query on its way to being refused.
  const personalPlayerIds = new Set<string>();
  const broadcastGalaxies = new Set<string>();
  for (const event of candidates) {
    if (event.playerId) {
      personalPlayerIds.add(event.playerId);
      continue;
    }
    const rule = pushRuleFor(event.eventType, payloadOf(event));
    if (rule?.lane === "broadcast" && event.galaxyId) broadcastGalaxies.add(event.galaxyId);
  }

  const byPlayer = new Map<string, Recipient>();
  const byGalaxy = new Map<string, Recipient[]>();

  if (personalPlayerIds.size > 0) {
    const rows = await db
      .select({ id: players.id, userId: players.userId })
      .from(players)
      .where(and(inArray(players.id, [...personalPlayerIds]), isNull(players.leftAt)));
    for (const row of rows) byPlayer.set(row.id, { playerId: row.id, userId: row.userId });
  }

  for (const galaxyId of broadcastGalaxies) {
    const rows = await db
      .select({ id: players.id, userId: players.userId })
      .from(players)
      .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)))
      .limit(config.maxBroadcastRecipients);
    byGalaxy.set(
      galaxyId,
      rows.map((r: (typeof rows)[number]) => ({ playerId: r.id, userId: r.userId }))
    );
  }

  const allRecipients = [...byPlayer.values(), ...[...byGalaxy.values()].flat()];
  const userIds = [...new Set(allRecipients.map((r) => r.userId))];
  const playerIds = [...new Set(allRecipients.map((r) => r.playerId))];

  // ── Batch-load the decision inputs ────────────────────────────────────
  const accounts = new Map<string, { notificationPrefs: unknown; pushSettings: unknown }>();
  const presence = new Map<string, Date>();
  const history = new Map<string, { collapseKey: string; sentAt: Date }[]>();

  if (userIds.length > 0) {
    const accountRows = await db
      .select({ id: users.id, notificationPrefs: users.notificationPrefs, pushSettings: users.pushSettings })
      .from(users)
      .where(inArray(users.id, userIds));
    for (const row of accountRows) accounts.set(row.id, row);

    const presenceRows = await db
      .select({ playerId: presenceSessions.playerId, lastSeenAt: presenceSessions.lastSeenAt })
      .from(presenceSessions)
      .where(inArray(presenceSessions.playerId, playerIds));
    for (const row of presenceRows) presence.set(row.playerId, row.lastSeenAt);

    // One window covers both volume rules: the coalescing window and the
    // rolling hour, whichever reaches further back.
    const historySince = new Date(now.getTime() - Math.max(config.coalesceWindowMs, 3_600_000));
    const sendRows = await db
      .select({ userId: pushSends.userId, collapseKey: pushSends.collapseKey, sentAt: pushSends.sentAt })
      .from(pushSends)
      .where(and(inArray(pushSends.userId, userIds), gt(pushSends.sentAt, historySince)));
    for (const row of sendRows) {
      const list = history.get(row.userId) ?? [];
      list.push({ collapseKey: row.collapseKey, sentAt: row.sentAt });
      history.set(row.userId, list);
    }
  }

  // ── Decide ────────────────────────────────────────────────────────────
  interface Planned {
    userId: string;
    collapseKey: string;
    eventType: string;
    outboxEventId: number;
    title: string;
    body: string;
    data: Record<string, string>;
  }
  const planned: Planned[] = [];

  for (const event of candidates) {
    const recipients = event.playerId
      ? (byPlayer.has(event.playerId) ? [byPlayer.get(event.playerId)!] : [])
      : event.galaxyId
        ? (byGalaxy.get(event.galaxyId) ?? [])
        : [];

    if (recipients.length === 0) {
      if (event.playerId === null) {
        // A public-lane row. Ask the ONE authority why it is refused rather
        // than re-deriving the answer here — `decidePush` reaches its lane
        // checks before it reads any recipient state, so a placeholder is
        // enough and the named reason lands in the soak metric. (A broadcast
        // rule over an empty galaxy also arrives here; it decides `send` and
        // nothing happens, which is correct.)
        const decision = decidePush({
          config,
          event: { eventType: event.eventType, playerId: null, galaxyId: event.galaxyId, payload: event.payload },
          recipient: NO_RECIPIENT,
          now,
        });
        if (!decision.send) bump(decision.reason);
      } else {
        // The player left the season between the write and this pass. Not a
        // policy decision — a resolution fact.
        bump("no_recipient");
      }
      continue;
    }

    for (const recipient of recipients) {
      const account = accounts.get(recipient.userId);
      const decision = decidePush({
        config,
        event: {
          eventType: event.eventType,
          playerId: event.playerId,
          galaxyId: event.galaxyId,
          payload: event.payload,
        },
        recipient: {
          userId: recipient.userId,
          prefs: (account?.notificationPrefs ?? {}) as Record<string, boolean>,
          settings: account?.pushSettings ?? {},
          presenceLastSeenAt: presence.get(recipient.playerId) ?? null,
          // In-pass sends are appended below, so two events sharing a
          // collapse key inside ONE batch coalesce exactly like two events
          // an hour apart. Without this the 40-events-in-a-tick case would
          // sail straight through — every one of them would read an empty
          // history, because none of them had been written yet.
          recentSends: history.get(recipient.userId) ?? [],
        },
        now,
      });
      if (!decision.send) {
        bump(decision.reason);
        continue;
      }
      stats.decided += 1;
      const list = history.get(recipient.userId) ?? [];
      list.push({ collapseKey: decision.collapseKey, sentAt: now });
      history.set(recipient.userId, list);
      planned.push({
        userId: recipient.userId,
        collapseKey: decision.collapseKey,
        eventType: event.eventType,
        outboxEventId: event.id,
        title: decision.title,
        body: decision.body,
        data: decision.data,
      });
    }
  }

  if (planned.length === 0) return stats;

  // ── Deliver ───────────────────────────────────────────────────────────
  const tokenRows = await db
    .select({ id: pushTokens.id, userId: pushTokens.userId, token: pushTokens.token, platform: pushTokens.platform })
    .from(pushTokens)
    .where(and(inArray(pushTokens.userId, [...new Set(planned.map((p) => p.userId))]), isNull(pushTokens.disabledAt)));
  const tokensByUser = new Map<string, typeof tokenRows>();
  for (const row of tokenRows) {
    const list = tokensByUser.get(row.userId) ?? [];
    list.push(row);
    tokensByUser.set(row.userId, list);
  }

  const messages: PushMessage[] = [];
  /** token → the planned sends riding it, so outcomes can be attributed. */
  const ledger: { plan: Planned; tokens: string[] }[] = [];
  for (const plan of planned) {
    const tokens = tokensByUser.get(plan.userId) ?? [];
    ledger.push({ plan, tokens: tokens.map((t: (typeof tokens)[number]) => t.token) });
    for (const row of tokens) {
      messages.push({
        token: row.token,
        platform: normalizePushPlatform(row.platform),
        title: plan.title,
        body: plan.body,
        data: plan.data,
        collapseKey: plan.collapseKey,
      });
    }
  }
  stats.messages = messages.length;

  let outcomes: PushDeliveryOutcome[] = [];
  if (messages.length > 0 && !config.dryRun) {
    outcomes = await withTimeout(deps.transport.send(messages), config.deliveryTimeoutMs);
  }
  const outcomeByToken = new Map(outcomes.map((o) => [o.token, o]));
  stats.delivered = outcomes.reduce((n, o) => (o.ok ? n + 1 : n), 0);

  // ── Ledger ────────────────────────────────────────────────────────────
  // Written even when every token failed, and even in `dryRun`: the ledger
  // is what makes coalescing work, and a burst that failed to deliver must
  // not become a burst that retries forever.
  await db.insert(pushSends).values(
    ledger.map((entry) => ({
      userId: entry.plan.userId,
      collapseKey: entry.plan.collapseKey,
      eventType: entry.plan.eventType,
      outboxEventId: entry.plan.outboxEventId,
      sentAt: now,
      tokensAttempted: entry.tokens.length,
      tokensDelivered: config.dryRun ? 0 : entry.tokens.filter((t) => outcomeByToken.get(t)?.ok).length,
      dryRun: config.dryRun,
    }))
  );

  // ── Token hygiene ─────────────────────────────────────────────────────
  stats.pruned = await reconcileTokens(db, outcomes, config, now);
  return stats;
}

/**
 * Apply the domain's `tokenFate` verdict to the token table.
 *
 * DELETE only what FCM has told us is provably gone (`UNREGISTERED` and
 * friends). Everything else is a strike, and a token is PARKED at the
 * threshold rather than deleted — the difference matters the day FCM returns
 * `UNAVAILABLE` for an hour, when deleting would empty the table and the only
 * way back is every player reopening the app.
 */
async function reconcileTokens(
  db: Db,
  outcomes: readonly PushDeliveryOutcome[],
  config: PushConfig,
  now: Date
): Promise<number> {
  const dead: string[] = [];
  const struck: string[] = [];
  const healthy: string[] = [];
  for (const outcome of outcomes) {
    const fate = tokenFate(outcome);
    if (fate === "prune") dead.push(outcome.token);
    else if (fate === "strike") struck.push(outcome.token);
    else healthy.push(outcome.token);
  }

  if (dead.length > 0) await db.delete(pushTokens).where(inArray(pushTokens.token, dead));
  if (healthy.length > 0) {
    await db
      .update(pushTokens)
      .set({ lastSuccessAt: now, failureCount: 0 })
      .where(inArray(pushTokens.token, healthy));
  }
  if (struck.length > 0) {
    await db
      .update(pushTokens)
      .set({ failureCount: dsql`${pushTokens.failureCount} + 1` })
      .where(inArray(pushTokens.token, struck));
    await db
      .update(pushTokens)
      .set({ disabledAt: now, disabledReason: "consecutive delivery failures" })
      .where(
        and(
          inArray(pushTokens.token, struck),
          isNull(pushTokens.disabledAt),
          dsql`${pushTokens.failureCount} >= ${config.tokenFailureThreshold}`
        )
      );
  }
  return dead.length;
}

/**
 * A hung or exploding transport must not hold the dispatcher's claiming
 * transaction open. Either way this yields NO outcomes, which means no token
 * is touched — not pruned, not even struck. That is deliberate: a strike is a
 * claim about a specific device, and a call that never completed says nothing
 * about any device. The attempt is still ledgered by the caller, so the
 * retry coalesces instead of hammering the same dead endpoint.
 */
async function withTimeout(
  promise: Promise<PushDeliveryOutcome[]>,
  ms: number
): Promise<PushDeliveryOutcome[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<PushDeliveryOutcome[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`push transport timed out after ${ms}ms`)), ms);
      }),
    ]);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/** Ledger rows older than the widest window are dead weight. Daily-tick sized. */
export async function prunePushSends(db: Db, opts: { olderThan: Date }): Promise<number> {
  const rows = await db.delete(pushSends).where(lt(pushSends.sentAt, opts.olderThan)).returning({ id: pushSends.id });
  return rows.length;
}
