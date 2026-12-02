/**
 * Content & progression — events (porting the SHIPPED v1 events system),
 * goals, streaks, player item inventory. Cross-season data (goals, streaks)
 * keys on userId; per-season data keys on playerId.
 */
import {
  pgTable,
  text,
  integer,
  bigint,
  boolean,
  timestamp,
  pgEnum,
  uuid,
  jsonb,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./identity.js";
import { players } from "./gameplay.js";
import { galaxies } from "./world.js";

export const eventCadence = pgEnum("event_cadence", ["adhoc", "daily", "season"]);
export const eventStatus = pgEnum("event_status", ["draft", "scheduled", "active", "ended", "archived"]);

export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(), // deterministic ids preserved from v1 (cycle/season-keyed)
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    cadence: eventCadence("cadence").notNull(),
    status: eventStatus("status").notNull().default("active"),
    title: text("title").notNull(),
    description: text("description").notNull(),
    tier: text("tier"),
    faction: text("faction"),
    minStanding: integer("min_standing"),
    minAlignment: integer("min_alignment"),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    recurrence: text("recurrence").notNull().default("none"),
    /** Validated objectives (structured; targets resolved at authoring). */
    objectives: jsonb("objectives").notNull(),
    rewards: jsonb("rewards").notNull(),
    createdBy: text("created_by").notNull().default("system"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("events_galaxy_status").on(t.galaxyId, t.status)]
);

export const playerEventProgress = pgTable(
  "player_event_progress",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("active"), // active|completed|claimed|failed
    progress: jsonb("progress").notNull().default({}),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("pep_pk").on(t.eventId, t.playerId), index("pep_player").on(t.playerId)]
);

/**
 * Goals (missions spec §4) — SEASON-scoped Bronze/Silver/Gold ladders.
 * The catalog is CONFIG data (game_config scope events/key goals), not a
 * table: definitions hot-reload like every other knob. Progress dies with
 * the season (player-keyed, cascade); cosmetic titles additionally land in
 * users.lifetimeStats.awards — the trophy case remembers.
 */
export const playerGoals = pgTable(
  "player_goals",
  {
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    goalId: text("goal_id").notNull(),
    progress: bigint("progress", { mode: "number" }).notNull().default(0),
    tiersClaimed: jsonb("tiers_claimed").notNull().default([]),
  },
  (t) => [uniqueIndex("player_goals_pk").on(t.playerId, t.goalId)]
);

/**
 * Epic re-commissions (#383): a lost (destroyed) epic may be rebuilt ONCE per
 * season per epic for domain EPIC_RECOMMISSION_FEE. A player row IS one
 * season enrollment, so the unique (player, goal) index is the
 * once-per-season rule — enforced here, not by a read-then-write.
 */
export const epicRecommissions = pgTable(
  "epic_recommissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    goalId: text("goal_id").notNull(),
    /** The commission (T5) class key of the epic rebuilt. */
    shipClassKey: text("ship_class_key").notNull(),
    fee: bigint("fee", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("epic_recommissions_once").on(t.playerId, t.goalId),
    check("epic_recommissions_fee_pos", sql`${t.fee} > 0`),
  ]
);


/**
 * Streaks (missions spec §4): any turn-spending action = a streak day.
 * ACCOUNT-level — the count survives seasons; milestone claims require an
 * active enrollment (payouts are seasonal). UTC day key + grace day.
 */
export const streaks = pgTable("streaks", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  current: integer("current").notNull().default(0),
  longest: integer("longest").notNull().default(0),
  lastActionDay: text("last_action_day"), // UTC "YYYY-MM-DD" (tz deferred, spec §7.3)
  graceUsed: boolean("grace_used").notNull().default(false),
  milestonesClaimed: jsonb("milestones_claimed").notNull().default([]),
});

/** Item inventory (event items etc.); catalog stays in code/config. */
export const playerItems = pgTable(
  "player_items",
  {
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    quantity: integer("quantity").notNull().default(1),
  },
  (t) => [uniqueIndex("player_items_pk").on(t.playerId, t.itemId)]
);

/**
 * Season insignia (2026-07-15) — earn-only, season-scoped flex. Deliberately
 * OPPOSITE to the cross-season cosmetics doctrine: rows are per-galaxy and
 * BURN with the season (galaxy cascade). Earned ONLY via events/goals/
 * streaks/named-NPC kills — never purchasable. The registry (keys, slots,
 * labels, glyphs) lives in @bbs/domain INSIGNIA_REGISTRY; rows carry the
 * RESOLVED label (dynamic mints like "Redmaw's Bane" resolve at grant).
 */
export const playerInsignia = pgTable(
  "player_insignia",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    /** Registry key; dynamic families mint suffixed keys ("npc_bane:<npcId>"). */
    insigniaKey: text("insignia_key").notNull(),
    /** Render slot (domain INSIGNIA_SLOTS) — denormalized for slot lookups. */
    slot: text("slot").notNull(),
    /** Resolved display label (e.g. "Redmaw's Bane"). */
    label: text("label").notNull(),
    grantedBy: text("granted_by").notNull(), // 'goal' | 'event' | 'kill' | 'admin'
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    /** Spendable insignia (cartographers_mark): non-null = consumed. */
    spentAt: timestamp("spent_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("player_insignia_once").on(t.playerId, t.insigniaKey),
    index("player_insignia_player").on(t.playerId),
  ]
);

/** Cross-season cosmetics (prestige doctrine: display-only, forever). */
export const userAwards = pgTable(
  "user_awards",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    awardId: text("award_id").notNull(),
    seasonId: text("season_id"),
    earnedAt: timestamp("earned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("user_awards_pk").on(t.userId, t.awardId)]
);
