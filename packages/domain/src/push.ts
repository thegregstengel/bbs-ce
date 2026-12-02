/**
 * Outbound push — the DECISION half (gap inventory #42 / #43).
 *
 * v2 has been writing FCM tokens since launch and has never sent a single
 * notification. In a game that ticks every four hours, "your planet is under
 * attack" only arrives if you happen to open the app. This module is the
 * pure, testable core of the pipeline that finally sends: given ONE outbox
 * event and ONE candidate recipient, decide whether a phone should buzz.
 *
 * PURE. No I/O, no clock, no RNG — `now`, prefs, presence and the send
 * history all arrive as arguments. The delivery half (token lookup, FCM
 * transport, stale-token pruning) lives in `@bbs/jobs/push` as an outbox
 * SINK, so push rides the same at-least-once dispatcher as everything else
 * rather than becoming a second delivery mechanism.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT SHIPS INERT. `DEFAULT_PUSH_CONFIG.enabled` is `false`, and only the
 * literal boolean `true` in the stored `push` config row can arm it. This is
 * not caution for its own sake: on 2026-08-04 an App Check enforcement flip
 * locked every player out of production in seconds because the Play Console ↔
 * Cloud project link had never been re-pointed after the legacy project was
 * deleted. FCM depends on THAT SAME linkage. A push pipeline that is live on
 * merge is a re-run of that incident with a different blast radius (this one
 * would be visible on every phone in the field). So: build it complete,
 * test it hard, ship it off, arm it deliberately — see
 * `docs/runbooks/push-notifications-2026-08-05.md`.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * WHAT IS WORTH WAKING A PHONE FOR — the whole allowlist is six rules, and
 * the bar is deliberately brutal: *an irreversible thing happened to
 * something you own, while you were not looking.* A feed item is not a push.
 * Concretely, a rule earns its place only if all four hold:
 *   1. It is ABOUT THE RECIPIENT — not about the galaxy, not about a corp.
 *   2. The recipient DID NOT CAUSE IT. If you tapped the button, you are
 *      holding the phone; the screen already told you.
 *   3. It is CONSEQUENTIAL — an asset lost, an attack survived or not, a
 *      season clock running out. Not a price move, not a sighting.
 *   4. It is RARE. Anything that can fire dozens of times a tick is a feed
 *      item however interesting it is.
 *
 * Explicitly NOT pushed, and why (these are the ones that look tempting):
 *   - Any event with a null `player_id`. That is the PUBLIC lane by the
 *     feed's visibility rule, and turning a public event into a personal
 *     push is how one port capture becomes a notification to every player in
 *     the galaxy. `personal` rules assert non-null; the ONE galaxy-wide
 *     story (`SeasonEndingSoon`) has to opt in through the `broadcast` lane,
 *     which is a separate, hand-audited list of length one.
 *   - Anything carrying `payload.corpId`. That key confines an event to the
 *     corp lane in live.ts. Corp chat is chat; chat is not push.
 *   - `BountyPosted` — the row's `player_id` is the POSTER, not the target,
 *     so "a bounty was posted on your head" is not addressable here without
 *     redirecting through the payload. It would also leak: the game shows a
 *     target their head money on their own Wanted card, at their own pace.
 *   - `OrdnanceTriggered` — the recipient is the captain who just flew into
 *     the minefield. By construction they are looking at the screen. (v1
 *     pushed the mine's OWNER; v2 emits no owner-side event for mines, and
 *     inventing one is out of scope for the pipeline.)
 *   - `TradeExecuted`, `PlayerMoved`, `PlayerWarped`, `ShipPurchased`,
 *     `GoalTierClaimed`, `NamedNpcSighted`, brags, announcements — you did
 *     it, or the galaxy did it. Feed.
 *
 * COALESCING. A tick can hand a single player forty events. The rule is the
 * one Wave 3's brags established: at most one push per `collapseKey` per
 * `coalesceWindowMs` (15 minutes), plus a hard per-player hourly ceiling.
 * The first event of a burst is the one that buzzes; the rest are silent,
 * NOT queued. Nothing is lost — the feed has all of it.
 */

// ---------------------------------------------------------------------------
// Config (game_config key `push`, global scope)
// ---------------------------------------------------------------------------

/** `game_config.key` the pipeline reads. Global scope: push is a property of
 *  the DEPLOYMENT (one FCM sender, one credential), not of a galaxy. */
export const PUSH_CONFIG_KEY = "push";

export interface PushConfig {
  /**
   * THE MASTER SWITCH, and the reason this file exists. Explicit opt-in:
   * only the literal `true` arms it. Unset, `"true"` as a string, `1`,
   * `"False"` — all read as OFF. A typo must never start sending.
   */
  enabled: boolean;
  /**
   * Second belt for the soak: with `enabled: true` and `dryRun: true` the
   * pipeline runs end-to-end — decides, coalesces, records the ledger — and
   * calls the transport with zero messages. Arming is therefore a two-step
   * flip, and step one is observable with no phone touched.
   */
  dryRun: boolean;
  /** One push per collapseKey per player per this window. */
  coalesceWindowMs: number;
  /** Hard ceiling per player per rolling hour, across ALL collapse keys. */
  maxPerHour: number;
  /**
   * Presence fresher than this ⇒ the player is in the app right now, so an
   * `awayOnly` rule stays silent. `presence_sessions.last_seen_at` is
   * heartbeat-refreshed by the live WS stream, so this is a real signal.
   */
  awayGraceMs: number;
  /** Event types an operator has muted without a redeploy. */
  mutedEventTypes: string[];
  /** Outbox events considered per dispatch pass (the sink's own fan-out cap). */
  maxEventsPerPass: number;
  /** Hard wall on one transport call; a hung FCM must not stall the drain. */
  deliveryTimeoutMs: number;
  /** Consecutive transport failures before a token is parked as dead. */
  tokenFailureThreshold: number;
  /** Recipients a single broadcast event may fan out to (a safety fuse). */
  maxBroadcastRecipients: number;
}

export const DEFAULT_PUSH_CONFIG: PushConfig = {
  enabled: false, // ← THE INERT SHIP. See the header.
  dryRun: false,
  coalesceWindowMs: 15 * 60_000, // the Wave 3 brag window, deliberately
  maxPerHour: 6,
  awayGraceMs: 5 * 60_000,
  mutedEventTypes: [],
  maxEventsPerPass: 200,
  deliveryTimeoutMs: 10_000,
  tokenFailureThreshold: 3,
  maxBroadcastRecipients: 5_000,
};

/**
 * Read a stored `push` row into a usable block. NEVER throws, and every
 * degraded path lands on a SAFER value, not a louder one — the `platform.ts`
 * fail-open precedent, inverted where "open" would mean "send". A row that
 * is garbage reads as `enabled: false`.
 */
export function pushConfig(raw: unknown): PushConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PUSH_CONFIG };
  const stored = raw as Partial<PushConfig>;
  const posInt = (v: unknown, fallback: number, min = 0): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min ? v : fallback;
  return {
    // Only the literal `true`. Everything else — including the STRING "true",
    // which is what a hand-edited JSON row most often contains — is off.
    enabled: stored.enabled === true,
    dryRun: stored.dryRun === true,
    coalesceWindowMs: posInt(stored.coalesceWindowMs, DEFAULT_PUSH_CONFIG.coalesceWindowMs, 0),
    maxPerHour: posInt(stored.maxPerHour, DEFAULT_PUSH_CONFIG.maxPerHour, 0),
    awayGraceMs: posInt(stored.awayGraceMs, DEFAULT_PUSH_CONFIG.awayGraceMs, 0),
    mutedEventTypes: Array.isArray(stored.mutedEventTypes)
      ? stored.mutedEventTypes.filter((t): t is string => typeof t === "string")
      : [],
    maxEventsPerPass: posInt(stored.maxEventsPerPass, DEFAULT_PUSH_CONFIG.maxEventsPerPass, 1),
    deliveryTimeoutMs: posInt(stored.deliveryTimeoutMs, DEFAULT_PUSH_CONFIG.deliveryTimeoutMs, 1),
    tokenFailureThreshold: posInt(stored.tokenFailureThreshold, DEFAULT_PUSH_CONFIG.tokenFailureThreshold, 1),
    maxBroadcastRecipients: posInt(stored.maxBroadcastRecipients, DEFAULT_PUSH_CONFIG.maxBroadcastRecipients, 0),
  };
}

/** Console-side validation. Runs THROUGH the accessor so an absent block passes. */
export function validatePushConfig(raw: unknown): string[] {
  const errors: string[] = [];
  if (raw !== undefined && raw !== null && typeof raw !== "object") {
    return ["push: config must be an object"];
  }
  const stored = (raw ?? {}) as Record<string, unknown>;
  if ("enabled" in stored && typeof stored.enabled !== "boolean") {
    errors.push('push: enabled must be a boolean — the STRING "true" does not arm the sender');
  }
  if ("dryRun" in stored && typeof stored.dryRun !== "boolean") errors.push("push: dryRun must be a boolean");
  for (const key of ["coalesceWindowMs", "maxPerHour", "awayGraceMs", "maxEventsPerPass", "deliveryTimeoutMs", "tokenFailureThreshold", "maxBroadcastRecipients"] as const) {
    if (key in stored && !(typeof stored[key] === "number" && Number.isSafeInteger(stored[key]) && (stored[key] as number) >= 0)) {
      errors.push(`push: ${key} must be a non-negative integer`);
    }
  }
  if ("mutedEventTypes" in stored && !Array.isArray(stored.mutedEventTypes)) {
    errors.push("push: mutedEventTypes must be an array of event-type strings");
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Per-player settings (users.push_settings)
// ---------------------------------------------------------------------------

/**
 * Quiet hours, expressed in the player's own wall clock.
 *
 * The client sends `utcOffsetMinutes` (what `-new Date().getTimezoneOffset()`
 * gives it) rather than an IANA zone, because the server must decide this in
 * a hot loop with no tz database and no ambient clock. A player who flies to
 * another timezone re-sends the offset the next time Settings opens; being
 * an hour off on a "do not wake me" window is a non-event.
 */
export interface PushQuietHours {
  enabled: boolean;
  /** Local hour the window opens, 0–23. */
  startHour: number;
  /** Local hour the window closes, 0–23. Wraps past midnight when < start. */
  endHour: number;
  /** Minutes EAST of UTC, e.g. −240 for US Eastern in summer. */
  utcOffsetMinutes: number;
}

export interface PushSettings {
  quietHours: PushQuietHours;
}

export const DEFAULT_PUSH_SETTINGS: PushSettings = {
  // Off by default: a player who never opens Settings should get the pushes
  // they opted into, not a silent window they never asked for.
  quietHours: { enabled: false, startHour: 22, endHour: 7, utcOffsetMinutes: 0 },
};

export function normalizePushSettings(raw: unknown): PushSettings {
  if (!raw || typeof raw !== "object") return { quietHours: { ...DEFAULT_PUSH_SETTINGS.quietHours } };
  const stored = (raw as { quietHours?: unknown }).quietHours;
  if (!stored || typeof stored !== "object") return { quietHours: { ...DEFAULT_PUSH_SETTINGS.quietHours } };
  const q = stored as Partial<PushQuietHours>;
  const hour = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23 ? v : fallback;
  return {
    quietHours: {
      enabled: q.enabled === true,
      startHour: hour(q.startHour, DEFAULT_PUSH_SETTINGS.quietHours.startHour),
      endHour: hour(q.endHour, DEFAULT_PUSH_SETTINGS.quietHours.endHour),
      utcOffsetMinutes:
        typeof q.utcOffsetMinutes === "number" && Number.isInteger(q.utcOffsetMinutes) && Math.abs(q.utcOffsetMinutes) <= 14 * 60
          ? q.utcOffsetMinutes
          : 0,
    },
  };
}

/**
 * Is `now` inside the player's quiet window? PURE — `now` is injected.
 *
 * `startHour === endHour` reads as DISABLED rather than as a 24-hour
 * blackout: a slider both ends of which landed on the same number must not
 * silence a player forever with no error to tell them why.
 */
export function withinQuietHours(now: Date, quiet: PushQuietHours): boolean {
  if (!quiet.enabled) return false;
  if (quiet.startHour === quiet.endHour) return false;
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const localMinutes = (((utcMinutes + quiet.utcOffsetMinutes) % 1440) + 1440) % 1440;
  const hour = Math.floor(localMinutes / 60);
  return quiet.startHour < quiet.endHour
    ? hour >= quiet.startHour && hour < quiet.endHour
    : hour >= quiet.startHour || hour < quiet.endHour; // wraps midnight
}

// ---------------------------------------------------------------------------
// The allowlist
// ---------------------------------------------------------------------------

/**
 * Which pref toggle governs a rule. These are the SAME strings as
 * `NOTIFICATION_PREF_CATEGORIES` in @bbs/contracts — that array is THE one
 * copy for the wire and the Settings screen. Domain may not import contracts
 * (the dependency runs the other way), so the drift guard lives where both
 * are importable: `push.integration.test.ts` asserts every category used by
 * a rule exists in `NOTIFICATION_PREF_CATEGORIES`.
 */
export type PushCategory = "combat" | "season" | "seasonCountdown" | "corp" | "economy" | "social" | "missions";

/** How a rule is addressed. See the header for why `broadcast` is length-one. */
export type PushLane = "personal" | "broadcast";

export interface PushRule {
  eventType: string;
  lane: PushLane;
  category: PushCategory;
  /**
   * Groups events that should buzz once. Several rules deliberately SHARE a
   * key — losing a planet and being raided on it inside the same quarter
   * hour is one story, not two.
   */
  collapseKey: string;
  /** Skip when presence says the player is in the app (see `awayGraceMs`). */
  awayOnly: boolean;
  /**
   * Narrows a shared event type to the copy that is actually about the
   * recipient. Pure predicate over the (untrusted) payload.
   */
  matches?: (payload: Record<string, unknown>) => boolean;
  title: (payload: Record<string, unknown>) => string;
  body: (payload: Record<string, unknown>) => string;
}

const str = (payload: Record<string, unknown>, key: string, fallback: string): string => {
  const v = payload[key];
  return typeof v === "string" && v.trim().length > 0 ? v.slice(0, 64) : fallback;
};
const num = (payload: Record<string, unknown>, key: string): number | null => {
  const v = payload[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/**
 * THE ALLOWLIST. Six rules. Adding a seventh is a design decision, not a
 * config change — the four tests in the header are the bar, and
 * `push.test.ts` asserts the shape of every rule here.
 */
export const PUSH_RULES: readonly PushRule[] = [
  {
    // The single most consequential thing that can happen to a captain.
    eventType: "ShipDestroyed",
    lane: "personal",
    category: "combat",
    collapseKey: "combat-loss",
    awayOnly: true,
    title: () => "Your ship was destroyed",
    body: (p) => {
      const sector = num(p, "sectorNumber");
      const cause = str(p, "cause", "combat");
      return sector === null
        ? `You lost your ship to ${cause}. An escape pod is waiting.`
        : `You lost your ship to ${cause}. You woke up in sector ${sector}.`;
    },
  },
  {
    // The DEFENDER's copy of a PvP battle. combat.ts writes two rows: the
    // attacker's carries `defenderPlayerId`, the defender's carries
    // `attackerPlayerId`. Only the latter is an event that happened TO you.
    eventType: "CombatResolved",
    lane: "personal",
    category: "combat",
    collapseKey: "combat-loss",
    awayOnly: true,
    matches: (p) => typeof p.attackerPlayerId === "string",
    title: () => "You were attacked",
    body: (p) => {
      const who = str(p, "attackerHandle", "Another captain");
      const winner = p.winner;
      if (winner === "defender") return `${who} attacked you — and lost.`;
      if (winner === "attacker") return `${who} attacked you and won.`;
      return `${who} attacked you.`;
    },
  },
  {
    // Someone put troops on your (or your corp's) planet. The attacker's own
    // copy carries role "attacker" and is filtered out here. Corp-mate copies
    // (#614) use role "corp" and share this push.
    eventType: "PlanetRaidReport",
    lane: "personal",
    category: "combat",
    collapseKey: "planet-under-attack",
    awayOnly: true,
    matches: (p) => p.role === "defender" || p.role === "corp",
    title: (p) => {
      const who = str(p, "attackerHandle", "An enemy captain");
      const planet = str(p, "planetName", "your planet");
      return `${who} is attacking ${planet}`;
    },
    body: (p) => {
      const who = str(p, "attackerHandle", "An enemy captain");
      const after = num(p, "garrisonAfter");
      const before = num(p, "garrisonBefore");
      if (after !== null && before !== null && before > after) {
        return `${who} killed ${before - after} garrison fighters. ${after} left standing.`;
      }
      return `${who} hit the planet. Check the garrison.`;
    },
  },
  {
    // Irreversible: the planet is now someone else's.
    eventType: "PlanetLost",
    lane: "personal",
    category: "combat",
    collapseKey: "planet-under-attack",
    awayOnly: true,
    title: (p) => `You lost ${str(p, "planetName", "a planet")}`,
    body: (p) => {
      const by = str(p, "capturedByHandle", "Another captain");
      const sector = num(p, "sectorNumber");
      return sector === null ? `${by} captured it.` : `${by} captured it in sector ${sector}.`;
    },
  },
  {
    // A limpet is a stakeout that pays only if you act on it before it
    // decays — the one v2 event whose entire value is timeliness. The
    // shared collapse key means a lane full of latches buzzes once.
    eventType: "LimpetAttached",
    lane: "personal",
    category: "combat",
    collapseKey: "limpet",
    awayOnly: true,
    title: () => "Your limpet found a mark",
    body: (p) => {
      const target = str(p, "targetHandle", "A ship");
      const sector = num(p, "sectorNumber");
      return sector === null ? `${target} is carrying your limpet.` : `${target} is carrying your limpet — sector ${sector}.`;
    },
  },
  {
    // THE ONLY BROADCAST RULE (gap #44). Four per season, ever. A season
    // ending is the one thing a player genuinely cannot learn any other way
    // if they are not in the app — v1 warned on feed AND push, v2 counted
    // down only inside the app.
    eventType: "SeasonEndingSoon",
    lane: "broadcast",
    category: "seasonCountdown",
    collapseKey: "season-countdown",
    awayOnly: true,
    title: (p) => `${str(p, "seasonName", "The season")} ends soon`,
    body: (p) => `${str(p, "label", "The season clock is running out")}. Spend your turns and bank what you can.`,
  },
];

const RULES_BY_TYPE = new Map<string, PushRule[]>();
for (const rule of PUSH_RULES) {
  const list = RULES_BY_TYPE.get(rule.eventType) ?? [];
  list.push(rule);
  RULES_BY_TYPE.set(rule.eventType, list);
}

/** Every event type on the allowlist — the sink's cheap pre-filter. */
export const PUSH_EVENT_TYPES: readonly string[] = [...RULES_BY_TYPE.keys()];

/** The rule that claims this event, or null. Payload predicates decide ties. */
export function pushRuleFor(eventType: string, payload: Record<string, unknown>): PushRule | null {
  const candidates = RULES_BY_TYPE.get(eventType);
  if (!candidates) return null;
  for (const rule of candidates) {
    if (!rule.matches || rule.matches(payload)) return rule;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export interface PushEventInput {
  eventType: string;
  /** The outbox row's own column. NULL = the public lane. */
  playerId: string | null;
  galaxyId: string | null;
  payload: unknown;
}

export interface PushRecipientInput {
  /** Firebase uid — push is addressed to an ACCOUNT, not a season enrollment. */
  userId: string;
  /** `users.notification_prefs`; a missing key means enabled (opt-out). */
  prefs: Record<string, boolean>;
  /** `users.push_settings`, raw — normalized here. */
  settings: unknown;
  /** `presence_sessions.last_seen_at`, or null when never connected. */
  presenceLastSeenAt: Date | null;
  /** Recent `push_sends` for this user, for coalescing + the hourly ceiling. */
  recentSends: readonly { collapseKey: string; sentAt: Date }[];
}

export type PushSkipReason =
  | "disabled"
  | "not_allowlisted"
  | "muted"
  | "public_event"
  | "lane_mismatch"
  | "corp_lane"
  | "payload_mismatch"
  | "master_off"
  | "opted_out"
  | "present"
  | "quiet_hours"
  | "coalesced"
  | "rate_limited";

export type PushDecision =
  | { send: false; reason: PushSkipReason }
  | {
      send: true;
      collapseKey: string;
      category: PushCategory;
      title: string;
      body: string;
      /** Rides the FCM `data` block — analytics and (later) deep links. */
      data: Record<string, string>;
    };

/**
 * The one decision. Every skip has a NAMED reason so the soak can be counted
 * rather than guessed at (the App Check runbook's `appcheck.observe` lesson:
 * a flip you cannot measure beforehand is a blind flip).
 *
 * The order matters and is defended by tests:
 *   1. the master switch, before anything else can cost a cycle;
 *   2. the ALLOWLIST and the LANE — the safety invariants, checked before
 *      any player-specific state, so no combination of prefs can turn a
 *      public event into a personal push;
 *   3. the player's own wishes;
 *   4. volume control.
 */
export function decidePush(input: {
  config: PushConfig;
  event: PushEventInput;
  recipient: PushRecipientInput;
  now: Date;
}): PushDecision {
  const { config, event, recipient, now } = input;

  // 1. Explicit opt-in. Nothing below this line runs on a shipped default.
  if (config.enabled !== true) return { send: false, reason: "disabled" };

  const payload = (event.payload && typeof event.payload === "object" ? event.payload : {}) as Record<string, unknown>;

  // 2a. Corp lane, before the allowlist: `payload.corpId` is the key live.ts
  // uses to confine an event to one corp's members. Nothing so keyed may
  // ever leave the app, whatever else it looks like.
  if (typeof payload.corpId === "string") return { send: false, reason: "corp_lane" };

  const rule = pushRuleFor(event.eventType, payload);
  if (!rule) {
    // Distinguish "never on the list" from "on the list but this copy of the
    // event is not about you" — the second is a routine, expected skip.
    return { send: false, reason: RULES_BY_TYPE.has(event.eventType) ? "payload_mismatch" : "not_allowlisted" };
  }
  if (config.mutedEventTypes.includes(event.eventType)) return { send: false, reason: "muted" };

  // 2b. THE LANE INVARIANT. A `personal` rule requires the row to name its
  // recipient in `player_id`; a null there is the public lane and must never
  // fan out. A `broadcast` rule requires the opposite.
  if (rule.lane === "personal" && event.playerId === null) return { send: false, reason: "public_event" };
  if (rule.lane === "broadcast" && event.playerId !== null) return { send: false, reason: "lane_mismatch" };

  // 3. The player's wishes. Opt-out semantics: a missing key is enabled.
  if (recipient.prefs.pushEnabled === false) return { send: false, reason: "master_off" };
  if (recipient.prefs[rule.category] === false) return { send: false, reason: "opted_out" };

  // 3b. Are they already looking at it? Presence is heartbeat-fresh only
  // while the live stream is attached, i.e. while the app is open.
  if (rule.awayOnly && recipient.presenceLastSeenAt !== null) {
    if (now.getTime() - recipient.presenceLastSeenAt.getTime() <= config.awayGraceMs) {
      return { send: false, reason: "present" };
    }
  }

  const settings = normalizePushSettings(recipient.settings);
  if (withinQuietHours(now, settings.quietHours)) return { send: false, reason: "quiet_hours" };

  // 4. Volume. Coalesce first (it is the specific rule), then the ceiling.
  const coalesceSince = now.getTime() - config.coalesceWindowMs;
  for (const sent of recipient.recentSends) {
    if (sent.collapseKey === rule.collapseKey && sent.sentAt.getTime() > coalesceSince) {
      return { send: false, reason: "coalesced" };
    }
  }
  const hourSince = now.getTime() - 3_600_000;
  const inLastHour = recipient.recentSends.reduce((n, s) => (s.sentAt.getTime() > hourSince ? n + 1 : n), 0);
  if (inLastHour >= config.maxPerHour) return { send: false, reason: "rate_limited" };

  const data: Record<string, string> = {
    eventType: event.eventType,
    collapseKey: rule.collapseKey,
    category: rule.category,
  };
  if (event.galaxyId) data.galaxyId = event.galaxyId;

  return {
    send: true,
    collapseKey: rule.collapseKey,
    category: rule.category,
    title: rule.title(payload),
    body: rule.body(payload),
    data,
  };
}

// ---------------------------------------------------------------------------
// Token lifecycle (pure half)
// ---------------------------------------------------------------------------

/** Where a token came from. Android and web take different FCM payloads. */
export type PushPlatform = "android" | "web" | "ios" | "unknown";

export function normalizePushPlatform(raw: unknown): PushPlatform {
  return raw === "android" || raw === "web" || raw === "ios" ? raw : "unknown";
}

/**
 * How the transport's per-token error maps onto the token's fate.
 *
 *  - `prune`  the token is provably dead (FCM `UNREGISTERED`, or an
 *             `INVALID_ARGUMENT` on the token field: the app was uninstalled
 *             or the registration was rotated). Delete the row; keeping it
 *             is a guaranteed failure on every future send.
 *  - `strike` transient or unclassified. Count it; a token that strikes out
 *            `tokenFailureThreshold` times in a row is parked, not deleted,
 *            so a bad afternoon at Google does not empty the table.
 *  - `keep`   delivered.
 */
export type TokenFate = "keep" | "strike" | "prune";

/** FCM v1 error codes that mean "this registration is gone". */
export const FCM_DEAD_TOKEN_CODES: readonly string[] = [
  "UNREGISTERED",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
];

export function tokenFate(outcome: { ok: boolean; errorCode?: string | null }): TokenFate {
  if (outcome.ok) return "keep";
  const code = outcome.errorCode ?? "";
  return FCM_DEAD_TOKEN_CODES.includes(code) ? "prune" : "strike";
}
