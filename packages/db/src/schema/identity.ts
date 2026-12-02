/**
 * Identity & security — accounts, admin RBAC, session intel, bans.
 * (Design: console decisions 2026-07-06 — full RBAC day one, player_sessions
 * telemetry with retention, 3-scope ban system with evasion review.)
 */
import {
  jsonb,
  pgTable,
  text,
  timestamp,
  boolean,
  pgEnum,
  uuid,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Account = Firebase Auth user (uid is the PK; Auth stays in the legacy project). */
export const users = pgTable("users", {
  id: text("id").primaryKey(), // Firebase uid
  email: text("email"),
  displayName: text("display_name"),
  /**
   * Rename cooldown clock (v1 `displayNameChangedAt`, #1087 leg 3). Lives on
   * the ACCOUNT, not on `players`, so leaving and rejoining a season cannot
   * reset it — the guard exists to stop mid-fight name swaps that dodge
   * combat-log attribution, and enrollment churn is the obvious dodge.
   * NULL = never renamed, so the first rename is always free.
   */
  displayNameChangedAt: timestamp("display_name_changed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  // Last-known session rollup (full history in player_sessions).
  lastPlatform: text("last_platform"), // 'android' | 'web'
  lastAppVersion: text("last_app_version"),
  lastIp: text("last_ip"),
  lastGeoCity: text("last_geo_city"),
  lastGeoRegion: text("last_geo_region"),
  lastGeoCountry: text("last_geo_country"),
  /**
   * DEPRECATED (2026-08-05, gap #42/#43) — nothing reads or writes this.
   *
   * The device registry is the `push_tokens` TABLE, which the outbound push
   * pipeline needs for things a jsonb array cannot hold: a per-token platform
   * tag (Android and web take different FCM message shapes), a liveness
   * timestamp, and a failure counter for pruning. This column is the older of
   * two parallel copies and it lost.
   *
   * IT IS KEPT, NOT DROPPED, ON PURPOSE. Every line of evidence says it is
   * empty in every environment — the only writer was `utilities.registerPush`,
   * which no shipped client has ever called (the pre-Phase-5b client
   * registered through the LEGACY Firebase callable, behind an
   * `isLegacyFirebaseProject` guard that is false in every per-env build; see
   * `git show 5a3e827:apps/mobile/src/utils/pushNotifications.ts`). But
   * "every line of evidence" is not the same as a `select count(*)` against
   * production, and the failure mode of being wrong is silent: every already
   * installed device becomes unreachable and nobody finds out until the first
   * send that should have worked and didn't.
   *
   * So the drop is a SEPARATE, VERIFIED follow-up. The runbook
   * (docs/runbooks/push-notifications-2026-08-05.md, "Retiring
   * users.fcm_tokens") carries the one query to run and the one line of SQL
   * to run after it comes back zero.
   */
  fcmTokens: jsonb("fcm_tokens").notNull().default([]),
  /** Push/notification category prefs (NOTIFICATION_PREF_CATEGORIES in @bbs/contracts — missing key = enabled). */
  notificationPrefs: jsonb("notification_prefs").notNull().default({}),
  /**
   * Non-boolean push settings — currently quiet hours (`PushSettings` in
   * @bbs/domain/push). Separate from `notification_prefs` because that jsonb
   * is a flat `Record<category, boolean>` on the wire and stays that way.
   */
  pushSettings: jsonb("push_settings").notNull().default({}),
  /** Cross-season rollups (v1 lifetimeStats — written on season leave/end). */
  lifetimeStats: jsonb("lifetime_stats").notNull().default({}),
  /**
   * 3.0 customization record (#513, decision D3): per-tab panel order /
   * hidden / collapsed, versioned — `UiLayout` in @bbs/contracts/ui-layout,
   * validated against THE panel registry there on every write. Account-level
   * like `notification_prefs` (cosmetic, carries across seasons). The EMPTY
   * object is the default and is what "Reset all" writes; a record that
   * fails validation on read normalizes to the defaults, never a 500.
   */
  uiLayout: jsonb("ui_layout").notNull().default({}),
}, (t) => [
  // The column is a JSON OBJECT by invariant (never an array / scalar) — the
  // shape inside it is the contracts schema's job.
  check("users_ui_layout_object", sql`jsonb_typeof(${t.uiLayout}) = 'object'`),
]);

export const adminRole = pgEnum("admin_role", ["owner", "admin", "moderator", "viewer"]);

export const adminUsers = pgTable("admin_users", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id),
  role: adminRole("role").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by"),
  notes: text("notes"),
});

export const devices = pgTable(
  "devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    /** Client-reported installation/device id (strongest on Android). */
    deviceKey: text("device_key").notNull(),
    platform: text("platform").notNull(), // 'android' | 'web'
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("devices_user_key").on(t.userId, t.deviceKey), index("devices_key").on(t.deviceKey)]
);

/** Session telemetry (retention-capped by a worker job; PII — admin-only surface). */
export const playerSessions = pgTable(
  "player_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    deviceId: uuid("device_id").references(() => devices.id),
    platform: text("platform").notNull(),
    appVersion: text("app_version"),
    ip: text("ip"),
    userAgent: text("user_agent"),
    geoCity: text("geo_city"),
    geoRegion: text("geo_region"),
    geoCountry: text("geo_country"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_user").on(t.userId), index("sessions_ip").on(t.ip), index("sessions_started").on(t.startedAt)]
);

export const banScope = pgEnum("ban_scope", ["account", "ip", "device"]);

export const bans = pgTable(
  "bans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: banScope("scope").notNull(),
    /** uid | CIDR | device_key depending on scope. */
    value: text("value").notNull(),
    reason: text("reason").notNull(),
    notes: text("notes"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null = permanent. IP bans should almost always be temporary. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (t) => [index("bans_scope_value").on(t.scope, t.value)]
);

/** Evasion signals: new accounts from banned IP/device land here for human review. */
export const banEvasionReview = pgTable("ban_evasion_review", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  matchedBanId: uuid("matched_ban_id")
    .notNull()
    .references(() => bans.id),
  detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
  resolved: boolean("resolved").notNull().default(false),
  resolution: text("resolution"), // 'cleared' | 'banned' + notes
});
