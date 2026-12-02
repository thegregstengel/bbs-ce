/**
 * Platform — config-as-data, feature flags, the world-patch ledger, the
 * transactional outbox, and the audit log. (Plan §2.5/§2.6; console design.)
 */
import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  uuid,
  jsonb,
  index,
  uniqueIndex,
  bigint,
  bigserial,
  pgEnum,
  date,
  primaryKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { galaxies } from "./world.js";

/**
 * game_config — versioned catalog rows. `scope` partitions the namespace:
 * 'global' | 'season:<id>' | 'galaxy:<id>'. Keys are catalog names
 * (port_archetypes, commodities, tax_tables, turn_costs, ship_classes,
 * tech_hub, contraband, xp_curve, …). Hot-reload via NOTIFY.
 */
export const gameConfig = pgTable(
  "game_config",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: text("scope").notNull().default("global"),
    key: text("key").notNull(),
    version: integer("version").notNull().default(1),
    value: jsonb("value").notNull(),
    active: boolean("active").notNull().default(true),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    changeNote: text("change_note"),
  },
  (t) => [
    // One ACTIVE row per scope+key; history rows keep active=false.
    uniqueIndex("config_active_unique").on(t.scope, t.key).where(sql`${t.active} = true`),
    index("config_key").on(t.key),
  ]
);

export const featureFlags = pgTable("feature_flags", {
  key: text("key").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  /** Optional targeting (galaxy list, % rollout). */
  rules: jsonb("rules").notNull().default({}),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * galaxy_passes — the world-patch ledger (§2.5): every generation pass /
 * live patch applied to a galaxy, with seed + params for determinism.
 */
export const galaxyPasses = pgTable(
  "galaxy_passes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    pass: text("pass").notNull(), // e.g. 'topology'
    version: text("version").notNull(), // e.g. 'v1'
    seed: text("seed").notNull(),
    params: jsonb("params").notNull().default({}),
    status: text("status").notNull().default("applied"), // applied|rolled_back|failed
    rowCounts: jsonb("row_counts").notNull().default({}),
    appliedBy: text("applied_by").notNull().default("system"),
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("passes_galaxy").on(t.galaxyId)]
);

/**
 * Tick boundary ledger — THE claim that makes a world tick idempotent per
 * cycle. Two independent triggers fire every boundary by design: the pg-boss
 * 4-hourly cron and the Cloud Scheduler dead-man ping five minutes later
 * (plus its own retries). Neither knows about the other, so every tick ran twice —
 * corp port upkeep charged 2×, delinquency grace halved, trading-post income
 * paid 2×, market restock 2×.
 *
 * The CLAIM decides, never the caller: whichever trigger arrives first inserts
 * the (galaxy, kind, boundary) row and does the work; everyone else conflicts
 * and no-ops. The dead-man switch therefore still works when pg-boss is dead —
 * it simply wins the claim instead.
 */
export const galaxyTicks = pgTable(
  "galaxy_ticks",
  {
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    /** 'cycle' (the 4h world tick) or 'daily' (the once-a-day extras). */
    kind: text("kind").notNull(),
    /** The cycle boundary this run belongs to (UTC, from getCycleBoundary). */
    boundaryAt: timestamp("boundary_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("galaxy_ticks_boundary").on(t.galaxyId, t.kind, t.boundaryAt)]
);

/**
 * xp_daily — THE season-pacing telemetry (100-ladder proposal, 2026-08-15).
 *
 * `players.xp` is a running total with no history and `game_log` records the
 * action but not the XP it produced, so before this table we could neither
 * reconstruct XP/day for a past season NOR attribute XP to a source — which
 * is exactly what you need in order to know WHICH faucet to re-tune.
 *
 * Deliberately a per-day AGGREGATE, not an event log: one upsert per award
 * into ~6 rows per player per day (a 9-month season with 500 players stays
 * under a million rows), where raw events would be tens of millions. It
 * answers median/p90 XP per day by source over time, and joins to game_log
 * for actions/day — enough to tell a season that ran hot on RATES from one
 * that ran hot on VOLUME.
 */
export const xpDaily = pgTable(
  "xp_daily",
  {
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id").notNull(),
    /** UTC calendar day the award landed on. */
    day: date("day").notNull(),
    /** XpSource: exploration | trade | combat | missions | landmarks | goals | planets. */
    source: text("source").notNull(),
    /** Sum of XP actually granted (post weight, post multiplier). */
    gained: bigint("gained", { mode: "number" }).notNull().default(0),
    /** How many awards rolled into `gained` — the denominator for per-award size. */
    awards: integer("awards").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.galaxyId, t.playerId, t.day, t.source] }),
    // The tuning query: a galaxy's whole season, day by day.
    index("xp_daily_galaxy_day").on(t.galaxyId, t.day),
    // Invariants live in the DB, not conventions (design guardrail): there is
    // no backfill for this table, so a typo'd source or a negative delta from
    // some future faucet is telemetry that is silently wrong FOREVER. The
    // source list mirrors domain XpSource — extending one means extending
    // both, and the CHECK failing loudly is exactly the point.
    check(
      "xp_daily_source_enum",
      sql`${t.source} in ('exploration', 'trade', 'combat', 'missions', 'landmarks', 'goals', 'planets')`
    ),
    check("xp_daily_gained_nonneg", sql`${t.gained} >= 0`),
    check("xp_daily_awards_nonneg", sql`${t.awards} >= 0`),
  ]
);

/**
 * npc_encounter_daily — NPC encounter telemetry (#333 / #413), the xp_daily
 * pattern: a per-day AGGREGATE, one upsert per contact or resolution.
 *
 * Answers "how often does something jump a captain, and what do they do
 * about it" per player per day. Contacts (`ambush` | `hail`) count every
 * encounter exactly once; resolutions count what a hail turned into (at most
 * once per hail — see pending_combat.resolution). `fled` is derived by the
 * report (hails − resolutions): walking away has no write path.
 *
 * Not the outbox: feed retention prunes `NpcAmbush` at 30 days, and this has
 * to answer for a whole season.
 */
export const npcEncounterDaily = pgTable(
  "npc_encounter_daily",
  {
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id").notNull(),
    /** UTC calendar day the contact / resolution landed on. */
    day: date("day").notNull(),
    /** NpcEncounterOutcome (@bbs/domain NPC_ENCOUNTER_OUTCOMES). */
    outcome: text("outcome").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.galaxyId, t.playerId, t.day, t.outcome] }),
    index("npc_encounter_daily_galaxy_day").on(t.galaxyId, t.day),
    // Mirrors domain NPC_ENCOUNTER_OUTCOMES — no backfill exists, so a typo
    // here would be silently-wrong telemetry forever. Fail loudly instead.
    check(
      "npc_encounter_daily_outcome_enum",
      sql`${t.outcome} in ('ambush', 'hail', 'fought', 'bribed', 'surrendered', 'jettisoned', 'scanned', 'traded', 'robbed')`
    ),
    check("npc_encounter_daily_count_nonneg", sql`${t.count} >= 0`),
  ]
);

/**
 * credit_ledger_daily — the faucet/sink ledger (#332, tuning plan §8.2).
 *
 * Credits minted vs destroyed, per galaxy, per UTC day, per category. Written
 * at the moment of the credit write (`recordCreditFlow` in @bbs/jobs, same
 * transaction) because most credit flows leave no amount anywhere else —
 * there is nothing to derive a rollup FROM, and no backfill.
 *
 * Transfers between players/corps are never rows here (vocabulary doc in
 * packages/domain credit-ledger.ts). Galaxy-wide, not per player: the levers
 * being tuned (levy, export, provisions, sinks) are economy-wide.
 */
export const creditLedgerDaily = pgTable(
  "credit_ledger_daily",
  {
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    /** UTC calendar day the flow landed on. */
    day: date("day").notNull(),
    /** CreditFlowCategory (domain CREDIT_FLOW_CATEGORIES). */
    category: text("category").notNull(),
    /** 'faucet' (minted) | 'sink' (destroyed) — fixed by the category. */
    kind: text("kind").notNull(),
    /** Sum of credits that flowed (always positive; `kind` gives the sign). */
    amount: bigint("amount", { mode: "number" }).notNull().default(0),
    /** How many writes rolled into `amount`. */
    entries: integer("entries").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.galaxyId, t.day, t.category] }),
    // Mirrors domain CREDIT_FLOW_CATEGORIES exactly — the domain test
    // credit-ledger.test.ts fails the build if the two drift.
    check(
      "credit_ledger_category",
      sql`${t.category} in ('starter_grant','trade_sell','npc_trade_sell','contraband_sale','port_tax_skim','npc_loot','siege_loot','raze_loot','port_levy','port_stake_dividend','faction_bounty','mission_reward','goal_reward','landmark_payout','planet_export','ship_trade_in','ship_rung_refund','trading_post_sales','bond_yield','trade_buy','trade_tax','npc_trade_buy','contraband_buy','fines','bribes','pirate_tribute','arrest_seizure','bounty_payoff','bounty_post_fee','ship_purchase','ship_upgrade','ship_rename','ship_refit','epic_recommission','repairs','munitions','provisions','port_intel','defense_contract','limpet_sweep','informant_hire','item_purchase','merc_hire','merc_wages','planet_claim','planet_structure','planet_mines','starbase_build','trading_post_build','corp_creation','corp_banner_fee','port_upkeep','port_fortify','port_stake','bond_early_fee','luxury_purchase','corp_dissolved','asset_forfeit','admin_reset','enrollment_reaped')`
    ),
    // The faucet half of the vocabulary — kind is fixed by the category.
    check(
      "credit_ledger_faucets",
      sql`(${t.kind} = 'faucet') = (${t.category} in ('starter_grant','trade_sell','npc_trade_sell','contraband_sale','port_tax_skim','npc_loot','siege_loot','raze_loot','port_levy','port_stake_dividend','faction_bounty','mission_reward','goal_reward','landmark_payout','planet_export','ship_trade_in','ship_rung_refund','trading_post_sales','bond_yield'))`
    ),
    check("credit_ledger_kind", sql`${t.kind} in ('faucet', 'sink')`),
    check("credit_ledger_amount_nonneg", sql`${t.amount} >= 0`),
    check("credit_ledger_entries_nonneg", sql`${t.entries} >= 0`),
  ]
);

/**
 * Transactional outbox — domain events written in the SAME transaction as
 * state changes; the worker fans them out (WS push, FCM, dispatcher
 * consumers, BigQuery batches). bigserial gives a total order per publisher.
 */
export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    galaxyId: text("galaxy_id"),
    playerId: uuid("player_id"),
    eventType: text("event_type").notNull(), // PlayerMoved, CombatResolved, …
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    exportedAt: timestamp("exported_at", { withTimezone: true }), // BigQuery batch marker
  },
  (t) => [index("outbox_unprocessed").on(t.processedAt), index("outbox_type_time").on(t.eventType, t.createdAt)]
);

/**
 * Pinned feed items (gap #23). v1 pinned by flipping a `pinned` flag on the
 * feed document; v2's feed IS the outbox, a high-volume append-only engine
 * bus that the dispatcher and the BigQuery export both scan — so the pin
 * lives BESIDE it, in a table that holds at most a handful of rows per
 * galaxy.
 *
 * The FK cascade is the point: deleting a post (single or bulk) unpins it
 * automatically, so a pin can never outlive the row it points at and the
 * feed hydrate can never resolve a pin to nothing.
 */
export const feedPins = pgTable(
  "feed_pins",
  {
    eventId: bigint("event_id", { mode: "number" })
      .primaryKey()
      .references(() => outboxEvents.id, { onDelete: "cascade" }),
    /** Denormalized so the per-galaxy cap and the hydrate read one table. */
    galaxyId: text("galaxy_id").notNull(),
    pinnedBy: text("pinned_by").notNull(),
    note: text("note"),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("feed_pins_galaxy").on(t.galaxyId, t.pinnedAt)]
);

/** Every admin mutation lands here (console: audit-everything). */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actorUserId: text("actor_user_id").notNull(),
    action: text("action").notNull(),
    targetKind: text("target_kind"),
    targetId: text("target_id"),
    reason: text("reason"),
    before: jsonb("before"),
    after: jsonb("after"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_actor_time").on(t.actorUserId, t.occurredAt)]
);

/**
 * Game log — every successful player MUTATION, written by the playerProcedure
 * middleware (one code path, total coverage). The forensics/history layer the
 * console reads ("show me everything that touched this port / this player /
 * this sector") and the aggregation substrate for end-of-season stats.
 * Append-only; galaxy-scoped rows die with the galaxy (cascade).
 */
export const gameLog = pgTable(
  "game_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** Account uid — survives enrollment; set even pre-join (bootstrap). */
    userId: text("user_id").notNull(),
    galaxyId: text("galaxy_id").references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id"),
    /** Player's sector AFTER the action (moves log their destination). */
    sectorNumber: integer("sector_number"),
    /** The tRPC procedure path — `trade.buy`, `nav.move`, `corps.create`, … */
    action: text("action").notNull(),
    /** Primary object acted on: port|planet|npc|corp|ship|player|sector|season|wormhole|corp-message. */
    targetKind: text("target_kind"),
    targetId: text("target_id"),
    /**
     * Sanitized procedure input — structural fields only (ids, amounts,
     * keys, flags). User-authored free text (message/body/note/notice/
     * reason/…) is redacted to `[redacted len=N]` at the ONE write path
     * (writeGameLog in apps/game routers/player.ts) — these rows survive
     * account deletion, so they record what was DONE, never what was said.
     */
    details: jsonb("details").notNull().default({}),
    /**
     * Which client build sent the mutation (#497): `android/2.11.0/3e15443`,
     * `web/…~ua:other` (declared platform disagrees with the UA),
     * `undeclared:android-okhttp` (pre-2.11 builds send no header),
     * `malformed:…`. Client-declared and spoofable — attribution, not proof.
     * Resolved + sanitized at the edge (@bbs/domain resolveClientLabel);
     * the CHECK pins the cap so a future write path can't store a blob.
     * Null on rows written before 0081.
     */
    client: text("client"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("game_log_client_len", sql`${t.client} is null or char_length(${t.client}) <= 96`),
    index("game_log_player_time").on(t.galaxyId, t.playerId, t.id),
    index("game_log_target_time").on(t.galaxyId, t.targetKind, t.targetId, t.id),
    index("game_log_sector_time").on(t.galaxyId, t.sectorNumber, t.id),
    index("game_log_user_time").on(t.userId, t.id),
    index("game_log_action").on(t.galaxyId, t.action, t.id),
  ]
);

/**
 * Player feedback (console: read + respond) — account-scoped; survives
 * seasons (no galaxy FK on purpose: feedback about an archived season
 * still matters).
 */
export const feedback = pgTable(
  "feedback",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    handle: text("handle"),
    galaxyId: text("galaxy_id"),
    body: text("body").notNull(),
    platform: text("platform"),
    appVersion: text("app_version"),
    status: text("status").notNull().default("new"), // new | responded | archived
    respondedBy: text("responded_by"),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("feedback_status_time").on(t.status, t.createdAt), index("feedback_user").on(t.userId)]
);

/**
 * Admin mail — operator → player messages (feedback replies, announcements).
 * Broadcasts fan out at send time (one row per recipient, grouped by
 * broadcastKey) so read/delete state is a per-row column and read receipts
 * are a GROUP BY. Account-scoped like feedback.
 */
export const adminMail = pgTable(
  "admin_mail",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    toUserId: text("to_user_id").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    sentBy: text("sent_by").notNull(),
    /** Reply-thread pointer when this mail answers a feedback row. */
    feedbackId: uuid("feedback_id"),
    /** Groups one blast — read receipts aggregate over this. */
    broadcastKey: uuid("broadcast_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [index("admin_mail_inbox").on(t.toUserId, t.deletedAt, t.createdAt), index("admin_mail_blast").on(t.broadcastKey)]
);

/** How a broadcast interrupts: a toast that slides in, or a modal that blocks. */
export const broadcastStyle = pgEnum("broadcast_style", ["toast", "modal"]);
/** Drives the client's icon/colour, and the modal queue's sort order. */
export const broadcastPriority = pgEnum("broadcast_priority", ["info", "warning", "critical"]);

/**
 * Admin broadcasts — the ONE interrupt channel. An operator notice that
 * players see as a toast or a blocking modal the next time their client
 * polls, for as long as the notice is live.
 *
 * Why its own table and not an `outbox_events` row: the outbox is the feed's
 * append-only bus. It has no expiry, no per-player state, and `admin.feed.
 * deleteBulk` exists to mow it down — a channel whose whole job is "this
 * notice is live until Tuesday, and each captain acknowledges it once"
 * needs both of those, and must not vanish in a spam sweep. Fan-out is one
 * row per galaxy (never per player) so a galaxy-wide notice stays one write
 * and one indexed read.
 *
 * The galaxy FK cascades: a broadcast is scoped to a season's world and
 * dies with it.
 */
export const adminBroadcasts = pgTable(
  "admin_broadcasts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    message: text("message").notNull(),
    style: broadcastStyle("style").notNull(),
    priority: broadcastPriority("priority").notNull(),
    /** Optional call to action rendered as a button on the modal/toast. */
    url: text("url"),
    urlLabel: text("url_label"),
    /** Null = live until revoked. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** Operator pulled it early — stops delivery without losing the record. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // THE player read: live notices for one galaxy, newest first.
    index("admin_broadcasts_live").on(t.galaxyId, t.revokedAt, t.expiresAt),
    index("admin_broadcasts_recent").on(t.createdAt),
  ]
);

/**
 * Per-account acknowledgement. Keyed by account uid rather than player id so
 * a captain who re-enrolls doesn't get last week's modal again, and so the
 * dismiss path needs no enrollment lookup. Cascades with the broadcast.
 */
export const adminBroadcastDismissals = pgTable(
  "admin_broadcast_dismissals",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    broadcastId: uuid("broadcast_id")
      .notNull()
      .references(() => adminBroadcasts.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("admin_broadcast_dismissals_once").on(t.broadcastId, t.userId),
    // The anti-join in the player read: "what has this account already seen".
    index("admin_broadcast_dismissals_mine").on(t.userId, t.broadcastId),
  ]
);
