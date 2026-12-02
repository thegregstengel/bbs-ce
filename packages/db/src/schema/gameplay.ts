/**
 * Gameplay — seasons, per-season players, ships, corps, combat, social.
 * Invariants live in the schema: credits can't go negative, turns are bounded,
 * one active ship per player. (Plan §2.2; design review C1/C3/C6.)
 */
import {
  primaryKey,
  pgTable,
  text,
  integer,
  bigint,
  bigserial,
  boolean,
  timestamp,
  pgEnum,
  uuid,
  jsonb,
  index,
  uniqueIndex,
  check,
  smallint,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./identity.js";
import { galaxies, planets, ports } from "./world.js";
// Feed reactions hang off the outbox row that IS the feed item. platform.ts
// imports only world.js, so this direction adds no cycle.
import { outboxEvents } from "./platform.js";

export const seasonStatus = pgEnum("season_status", [
  "creating",
  "active",
  "ending",
  "finalizing",
  "ended",
  "archived",
]);

export const seasons = pgTable("seasons", {
  id: text("id").primaryKey(), // human-readable slug
  galaxyId: text("galaxy_id").references(() => galaxies.id),
  name: text("name").notNull(),
  status: seasonStatus("status").notNull().default("creating"),
  startAt: timestamp("start_at", { withTimezone: true }),
  endAt: timestamp("end_at", { withTimezone: true }),
  maxPlayers: integer("max_players").notNull().default(100),
  /** Season wizard output: theme archetype + pass params + config overrides. */
  config: jsonb("config").notNull().default({}),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Season-end ceremony (meta-social spec §5): the browsable Past Seasons record. */
export const seasonSummaries = pgTable("season_summaries", {
  seasonId: text("season_id")
    .primaryKey()
    .references(() => seasons.id),
  galaxyId: text("galaxy_id").notNull(),
  name: text("name").notNull(),
  headline: text("headline").notNull(),
  /** [{category, label, icon, playerId, handle, value}] — the 9+3+1 medal table. */
  categoryWinners: jsonb("category_winners").notNull(),
  /** Top-10 standings [{playerId, handle, score, xp, credits}]. */
  topBoard: jsonb("top_board").notNull(),
  /** Faction war outcome {winner, scores} (factions spec §6). */
  war: jsonb("war").notNull().default({}),
  playerCount: integer("player_count").notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
});

/**
 * Season-countdown ledger (v1 seasonCountdownSystem's warned7d/3d/24h/1h
 * flags, normalized). One row per (season, threshold) is THE exactly-once
 * claim: the insert races, the unique index decides, and only the winner
 * writes the feed event — so a re-run, a dead-man ping and the 5-minute
 * sweep can all fire at once without double-posting.
 *
 * `announced: false` = recorded WITHOUT posting (the warning was stale, or
 * longer than the season itself), which is what stops "7 days remain" from
 * ever landing on a 2-day season.
 */
export const seasonWarnings = pgTable(
  "season_warnings",
  {
    seasonId: text("season_id")
      .notNull()
      .references(() => seasons.id, { onDelete: "cascade" }),
    /** SeasonConfig.warningThresholds[].key — '7d', '3d', '24h', '1h', … */
    thresholdKey: text("threshold_key").notNull(),
    announced: boolean("announced").notNull().default(true),
    firedAt: timestamp("fired_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("season_warnings_pk").on(t.seasonId, t.thresholdKey)]
);

/** Per-season enrollment — the hot row of the whole game. */
export const players = pgTable(
  "players",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    handle: text("handle").notNull(),
    credits: bigint("credits", { mode: "number" }).notNull().default(5000),
    bankCredits: bigint("bank_credits", { mode: "number" }).notNull().default(0),
    xp: bigint("xp", { mode: "number" }).notNull().default(0),
    level: integer("level").notNull().default(1),
    turns: smallint("turns").notNull().default(250),
    maxTurns: smallint("max_turns").notNull().default(250),
    lastTurnReset: timestamp("last_turn_reset", { withTimezone: true }).notNull().defaultNow(),
    sectorNumber: integer("sector_number").notNull().default(0),
    alignment: integer("alignment").notNull().default(0),
    /** Equipped permanent event items (max 3 slots; reversible; #1111). */
    equippedEventItems: jsonb("equipped_event_items").notNull().default([]),
    /** Active reward boosters: { xp?: {pct, expiresAt}, credit?: {...} } (events). */
    boosters: jsonb("boosters").notNull().default({}),
    /** Cosmetic unlocks: { titles: [], badges: [] } — display-only (doctrine; ship skins removed 2026-07-15). */
    cosmetics: jsonb("cosmetics").notNull().default({}),
    /** Faction standing ledger (factions spec §3: federation/pirate/guild, 1%/day decay). */
    standing: jsonb("standing").notNull().default({}),
    /** Consumable inventory (v1: fighters/beacons/cloaking devices — items leg). */
    inventory: jsonb("inventory").notNull().default({}),
    /** Ship cloak: hidden until this instant (v1 cloakedUntil — breaks on any action). */
    cloakedUntil: timestamp("cloaked_until", { withTimezone: true }),
    // (v1's `reputation` jsonb died in the factions consolidation — spec §1:
    // one standing ledger, three factions; `reputation.neutral` never read.)
    stats: jsonb("stats").notNull().default({}), // per-season counters (kills, trades, …)
    corpId: uuid("corp_id"),
    /** Post-combat PvP immunity (conflict spec §2 — 2 minutes, config-driven write). */
    pvpImmuneUntil: timestamp("pvp_immune_until", { withTimezone: true }),
    /**
     * Pending escape-pod destination choice (hull spec §6): non-null ⇔ the
     * player's ship was destroyed and they must pick Sector 0 or their
     * starbase. Shape: { planetId, planetName, sectorNumber } — denormalized
     * at destruction time, re-validated when the choice is made.
     */
    podChoice: jsonb("pod_choice"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    /**
     * When this player dismissed THIS season's end-of-season recap (v1's
     * seenSeasonRecap). The enrollment row is season-scoped and survives
     * season end (only `leftAt` is stamped), so the ack is per-season by
     * construction — next season's recap still shows.
     */
    recapAckedAt: timestamp("recap_acked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("players_user_galaxy").on(t.userId, t.galaxyId),
    index("players_galaxy").on(t.galaxyId),
    // v1 join rules as DB invariants: handles are case-insensitively unique
    // among players currently IN a galaxy, and a user has at most one live
    // enrollment across all galaxies ("leave before joining another").
    uniqueIndex("players_handle_active").on(t.galaxyId, sql`lower(${t.handle})`).where(sql`${t.leftAt} IS NULL`),
    uniqueIndex("players_one_active").on(t.userId).where(sql`${t.leftAt} IS NULL`),
    check("credits_nonneg", sql`${t.credits} >= 0`),
    check("bank_nonneg", sql`${t.bankCredits} >= 0`),
    check("turns_bounds", sql`${t.turns} >= 0 AND ${t.turns} <= ${t.maxTurns}`),
    check("alignment_bounds", sql`${t.alignment} >= -1000 AND ${t.alignment} <= 1000`),
  ]
);

/**
 * First-visit ledger (v1 sectorHistory): drives exploration XP, warp targets
 * (ship-tech leg), and "visited" flags on scans. Player is per-galaxy, so the
 * galaxy is implied.
 */
export const sectorVisits = pgTable(
  "sector_visits",
  {
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    firstVisitedAt: timestamp("first_visited_at", { withTimezone: true }).notNull().defaultNow(),
    lastVisitedAt: timestamp("last_visited_at", { withTimezone: true }).notNull().defaultNow(),
    /** Times visited (v1 Recent Sectors "Visited Nx"). */
    visitCount: integer("visit_count").notNull().default(1),
    /** Private captain's note for this sector (nav extras). */
    note: text("note"),
    /** Starred on the captain's sector list (nav extras, v1 parity). */
    favorite: boolean("favorite").notNull().default(false),
    /** Captain's own category for a starred sector (#416) — private free text, null when untagged. */
    favoriteTag: text("favorite_tag"),
  },
  (t) => [uniqueIndex("sector_visits_pk").on(t.playerId, t.sectorNumber)]
);

/**
 * STARNAV 2002 chart (starnav-spec v1.0 §3.2, 3.0 E11). Per-captain cache of
 * what the sensors already TOLD the captain — the passive sweep, active scans,
 * paid intel and arrivals write here inside their own transactions; a row is
 * never downgraded (`@bbs/domain` mergeChartRow is the ONE copy of that
 * rule). `sector_visits` stays authoritative for "visited" (warp eligibility,
 * XP, missions); this table only remembers resolution + age. Never a source
 * of truth, never read by the game rules — the chart reads it, nothing else.
 *
 * Masking (§8 / A7 / #501): rows are private to `player_id`; the read path
 * returns only this captain's rows and filters `links` to pairs where both
 * ends have a row. Deployables store kind + quantity only — owner never.
 */
export const sectorChart = pgTable(
  "sector_chart",
  {
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    /** Best resolution ever achieved — ghost < empty < poi < full ≈ scan. */
    detail: text("detail").notNull(),
    /** Best-resolution timestamp (refreshes when resolved at ≥ the stored rank). */
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
    // Stable facts copied at seen time (null until a tier that tells them).
    region: text("region"),
    territory: text("territory"),
    gridX: integer("grid_x"),
    gridY: integer("grid_y"),
    /** Out-links the captain was shown (sweep connections / arrival neighbors); masked again on read. */
    links: integer("links").array().notNull().default(sql`'{}'::integer[]`),
    /** {ports, tradingPosts, planets, landmarks} — poi+ tiers. */
    poi: jsonb("poi"),
    /** {players, npcs, hostileNpcs, seenAt} — full/scan only, drawn with age. */
    live: jsonb("live"),
    /** Hazard types — from a scan, or from standing in it. */
    hazards: text("hazards").array().notNull().default(sql`'{}'::text[]`),
    /** [{kind, quantity}] — scans at StarNav ≥ detection level; owner never stored. */
    deployables: jsonb("deployables").notNull().default([]),
    /** {portId: {commodity: {buy, sell, at}}} — the L3 price memory (leg 5 writes it). */
    prices: jsonb("prices"),
    /**
     * Newest price write (leg 5). Never a resolution — `seen_at` stays the
     * best-resolution stamp — but the chart read's `since` diff keys on it so
     * an Exchange refresh / quote reaches a client already holding the row.
     */
    pricesAt: timestamp("prices_at", { withTimezone: true }),
    /**
     * {enemyPlanets, enemyPorts, at} — enemy control AS LAST SEEN (control
     * colouring, 2026-10-20): written at poi+ sightings from arrival / active
     * scan / sweep with the viewer's corp AT sighting time; a newer `at`
     * replaces an older one (domain mergeChartRow). Never a live feed; never
     * names a holder; deployable owners stay unrevealed. Null = not yet seen.
     */
    control: jsonb("control"),
    /**
     * Server revision stamp (#589): bumped by the `sector_chart_touch` DB
     * trigger on EVERY update that changes the row — merge writes, price
     * writes, and hand-run data fixes alike (migration 0086). The chart read
     * folds it into changed_at, so a server-side CLEAR (which moves the other
     * stamps backwards or not at all) still re-ships the row on the next
     * `since` refresh. Never shown to the client; never a resolution.
     */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.playerId, t.sectorNumber] }),
    index("sector_chart_player_seen").on(t.playerId, t.seenAt),
    check("sector_chart_detail", sql`${t.detail} in ('ghost', 'empty', 'poi', 'full', 'scan')`),
  ]
);

export const ships = pgTable(
  "ships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    /** Catalog key (hull catalog = data; faction identity real — design C1). */
    classKey: text("class_key").notNull(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(false),
    holds: integer("holds").notNull(),
    shields: integer("shields").notNull(),
    fighters: integer("fighters").notNull(),
    torps: integer("torps").notNull(),
    /** Current hull (hull spec §2.2) — max derives via maxStatsFor, never stored. Hull 0 = destroyed. */
    hull: integer("hull").notNull(),
    upgrades: jsonb("upgrades").notNull().default({}),
    /**
     * Credits charged when this hull was bought (faction discount included) —
     * hangar "Paid" display (v2.0.4). 0 for starter/grant/pool hulls; NULL on
     * rows predating the column (clients render "Paid —").
     */
    purchasePrice: integer("purchase_price"),
    /** Equipped event permanents (3-slot pool, ported from v1 #1111). */
    equippedItems: jsonb("equipped_items").notNull().default([]),
    /** Landed on an own/corp planet (PvP shield #1006; moving auto-launches). */
    landedOnPlanet: uuid("landed_on_planet"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ships_player").on(t.playerId),
    // Multi-ship rule from v1 epic #879: exactly one active ship per player.
    uniqueIndex("ships_one_active").on(t.playerId).where(sql`${t.active} = true`),
    check("ship_stats_nonneg", sql`${t.holds} >= 0 AND ${t.shields} >= 0 AND ${t.fighters} >= 0 AND ${t.torps} >= 0`),
    check("ship_hull_nonneg", sql`${t.hull} >= 0`),
  ]
);

export const shipCargo = pgTable(
  "ship_cargo",
  {
    shipId: uuid("ship_id")
      .notNull()
      .references(() => ships.id, { onDelete: "cascade" }),
    commodity: text("commodity").notNull(),
    units: integer("units").notNull().default(0),
    contraband: boolean("contraband").notNull().default(false),
    /**
     * Weighted-average acquisition cost per unit (credits, rounded) — the
     * lot's cost basis for real profit on sells. Buys blend the true
     * acquisition cost (subtotal+tax+fee) in; sells never touch it. Cargo
     * acquired for free (loot, planet withdrawals, fleet delivery) stays at
     * 0 — full profit by design (v1 of cost basis).
     */
    avgCost: integer("avg_cost").notNull().default(0),
  },
  (t) => [
    uniqueIndex("cargo_pk").on(t.shipId, t.commodity, t.contraband),
    check("units_nonneg", sql`${t.units} >= 0`),
    check("avg_cost_nonneg", sql`${t.avgCost} >= 0`),
  ]
);

/**
 * Corp ship pool (walkthrough item 23; v1 guide "The Ship Pool"): a donated
 * ship converts to a STORED SPEC — no owner, no cargo (deleted on donation).
 * Rows key to the starbase PLANET, so planet capture carries the pool with
 * everything else; a corpless captor holds it orphaned-but-intact (claimable
 * once a corp forms around the new owner). Claim re-materializes a ships row
 * (inactive, empty) for any member of the CURRENT owner's corp in-sector.
 */
export const pooledShips = pgTable(
  "pooled_ships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    planetId: uuid("planet_id")
      .notNull()
      .references(() => planets.id, { onDelete: "cascade" }),
    donorPlayerId: uuid("donor_player_id"),
    /** Denormalized so the pool listing survives roster churn without a join. */
    donorHandle: text("donor_handle").notNull(),
    // The preserved spec (v1: class/tier/holds/shields/fighters/torps/upgrades/drives/StarNav).
    classKey: text("class_key").notNull(),
    name: text("name").notNull(),
    holds: integer("holds").notNull(),
    shields: integer("shields").notNull(),
    fighters: integer("fighters").notNull(),
    torps: integer("torps").notNull(),
    hull: integer("hull").notNull(),
    upgrades: jsonb("upgrades").notNull().default({}),
    equippedItems: jsonb("equipped_items").notNull().default([]),
    donatedAt: timestamp("donated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pooled_ships_planet").on(t.planetId),
    check(
      "pooled_stats_nonneg",
      sql`${t.holds} >= 0 AND ${t.shields} >= 0 AND ${t.fighters} >= 0 AND ${t.torps} >= 0 AND ${t.hull} >= 0`
    ),
  ]
);

export const corps = pgTable(
  "corps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * Corp banner alignment: federation | independent | pirate.
     * GAMEPLAY-LIVE as of the corp alignment mechanics spec v0.1 (APPROVED
     * 2026-08-04, docs/specs/corp-alignment-mechanics-spec--v0.1--2026-08-04.md)
     * behind the `corp_alignment.enabled` game_config flag: it gates
     * membership (§3), port holding (§5.1), the hold cap (§5.2) and the
     * occupation levy (§5.3) — and NOTHING else. It is never a stat: no
     * price band, docking gate, combat bonus, arrest or war-score term ever
     * reads this column (§5.4/§6).
     */
    alignment: text("alignment").notNull().default("independent"),
    /** Spec §4.1 — last banner flip; NULL = never flipped (the §9 free-flip grandfather). */
    alignmentChangedAt: timestamp("alignment_changed_at", { withTimezone: true }),
    /** Cosmetic legacy (design C3): stable across seasons for re-registration. */
    legacyKey: text("legacy_key"),
    leaderPlayerId: uuid("leader_player_id").notNull(),
    /**
     * The founder — IMMUTABLE. `leader_player_id` is the CURRENT leader and
     * transferLeadership overwrites it, so before this column the only record
     * of who founded a corp was a `corp_ledger` 'corp_founded' row, which is
     * both prunable (2000 rows / 90 days, @bbs/jobs ticks) and cascade-deleted
     * on dissolve. Written once at creation and never updated.
     */
    foundedByPlayerId: uuid("founded_by_player_id").notNull(),
    joinPolicy: text("join_policy").notNull().default("request"), // open|request|invite
    bankCredits: bigint("bank_credits", { mode: "number" }).notNull().default(0),
    /**
     * Σ port levy this corp has banked this season (#389 Protection Racket).
     * processPortUpkeep adds the holder's levy here in the same tx as the
     * credit; the season-end ceremony reads it (the corp ledger is pruned,
     * so it cannot answer for a whole season).
     */
    levyCollected: bigint("levy_collected", { mode: "number" }).notNull().default(0),
    policies: jsonb("policies").notNull().default({}),
    memberCap: integer("member_cap").notNull().default(10), // max(10, maxPlayers/5) — C3
    /** Corp MOTD (meta-social spec §1: 500 chars, Leader/Officer). */
    notice: text("notice"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Case-insensitive per-galaxy uniqueness (v1 slugged names; DB is the last word).
    uniqueIndex("corps_galaxy_name").on(t.galaxyId, sql`lower(${t.name})`),
    check("corp_bank_nonneg", sql`${t.bankCredits} >= 0`),
    check("corp_levy_collected_nonneg", sql`${t.levyCollected} >= 0`),
    // Corp alignment spec §9 step 1 + §11.12: the banner vocabulary is
    // CORP_ALIGNMENTS in @bbs/domain and the DB is the last word. The column
    // was unconstrained text before this spec.
    check("corp_alignment_enum", sql`${t.alignment} in ('federation','independent','pirate')`),
  ]
);

/** Invites (officer-sent) and join requests (player-sent) — v1 #1076, now first-class. */
export const corpInvites = pgTable(
  "corp_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    corpId: uuid("corp_id")
      .notNull()
      .references(() => corps.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // 'invite' | 'request'
    status: text("status").notNull().default("pending"), // pending | accepted | approved | rejected
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    // One live invite/request per player per corp per kind.
    uniqueIndex("corp_invites_live").on(t.corpId, t.playerId, t.kind).where(sql`${t.status} = 'pending'`),
    index("corp_invites_player").on(t.playerId),
  ]
);

export const corpMembers = pgTable(
  "corp_members",
  {
    corpId: uuid("corp_id")
      .notNull()
      .references(() => corps.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"), // leader|officer|member
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * Corp alignment spec §3.3 — when this member's alignment first crossed
     * the banner's hostility ceiling. The 4h tick stamps it, clears it on
     * return, and discharges at `driftGraceTicks` (48h). NULL = in tolerance.
     */
    outOfBannerSince: timestamp("out_of_banner_since", { withTimezone: true }),
  },
  (t) => [uniqueIndex("corp_members_pk").on(t.corpId, t.playerId)]
);

/**
 * Corp ledger — the v1 `corps/{id}/logs` subcollection, restored (gap #27).
 *
 * A row per bank movement and per management action, written IN the same
 * transaction as the action itself. `actor_handle` / `target_handle` are
 * denormalized so history stays readable after the roster churns (and after
 * the FK nulls on a player delete) without a join.
 *
 * The action vocabulary is CORP_LEDGER_ACTIONS in @bbs/domain; the CHECK
 * below is the DB having the last word on it (the corp_alignment_enum
 * pattern). `amount` is signed from the CORPORATION's point of view:
 * positive = credits into the treasury, negative = out of it.
 */
export const corpLedger = pgTable(
  "corp_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    corpId: uuid("corp_id")
      .notNull()
      .references(() => corps.id, { onDelete: "cascade" }),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    /** NULL = a system actor (the upkeep tick). Set-null so a departed player never erases the row. */
    actorPlayerId: uuid("actor_player_id").references(() => players.id, { onDelete: "set null" }),
    actorHandle: text("actor_handle"),
    action: text("action").notNull(),
    /** Signed, corp-relative; NULL for actions that move no credits. */
    amount: bigint("amount", { mode: "number" }),
    targetPlayerId: uuid("target_player_id").references(() => players.id, { onDelete: "set null" }),
    targetHandle: text("target_handle"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The activity feed reads newest-first per corp; the keyset cursor is `id`.
    index("corp_ledger_feed").on(t.corpId, t.id),
    check(
      "corp_ledger_action",
      sql`${t.action} in ('bank_deposit','bank_withdraw','fleet_loot','port_upkeep','port_levy','corp_founded','member_joined','member_left','member_kicked','member_promoted','member_demoted','leadership_transferred','invite_sent','request_approved','request_rejected','policies_updated','join_policy_changed','notice_updated','banner_changed','port_fortified')`
    ),
    // Purely-credit actions must carry their amount — a bank row with a NULL
    // amount is an unauditable row, which is the whole bug this table closes.
    check(
      "corp_ledger_bank_amount",
      sql`(${t.action} not in ('bank_deposit','bank_withdraw','fleet_loot','port_upkeep','port_levy')) or (${t.amount} is not null)`
    ),
  ]
);

/** Corp chat (design review: corp chat + presence, no DMs) — S2 leg 4b. */
export const corpMessages = pgTable(
  "corp_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    corpId: uuid("corp_id")
      .notNull()
      .references(() => corps.id, { onDelete: "cascade" }),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    // Denormalized so history survives roster churn without a join.
    handle: text("handle").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("corp_messages_channel").on(t.corpId, t.id), check("corp_messages_body_len", sql`char_length(body) between 1 and 500`)]
);

/** Sector presence (meta-social spec §2): a row = a live WS session. */
export const presenceSessions = pgTable(
  "presence_sessions",
  {
    playerId: uuid("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    /** Heartbeat-refreshed; stale rows (dead instances) sweep on the tick. */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("presence_by_galaxy").on(t.galaxyId, t.lastSeenAt)]
);

/**
 * Comms read watermarks (comms-hub v0.3 §1.3): per player, per channel, the
 * highest row id the player has SEEN. Server-side so badges survive a
 * reinstall and agree across devices. `galaxy` watermarks outbox_events ids
 * (only the player's private-lane rows count as unread), `corp` watermarks
 * corp_messages ids, `hails` is reserved for leg 5.
 */
export const commsReads = pgTable(
  "comms_reads",
  {
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    lastSeenId: bigint("last_seen_id", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.playerId, t.channel] }),
    check("comms_reads_channel", sql`channel in ('galaxy','corp','hails')`),
  ]
);

/**
 * Galaxy posts (comms-hub v0.3 §3): free player posts in the Comms → Galaxy
 * channel — the replacement for paid announcements. NOT outbox rows: a post
 * is chatter, not a story, so it never reaches sinks/recap/BigQuery. Public
 * to the galaxy; `hidden_at` is the moderation hide (leg 6) — hidden rows
 * stay for evidence and never render.
 */
export const galaxyMessages = pgTable(
  "galaxy_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    /** Denormalized so history survives renames/leaves without a join. */
    handle: text("handle").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    hiddenBy: text("hidden_by"),
  },
  (t) => [index("galaxy_messages_channel").on(t.galaxyId, t.id), check("galaxy_messages_body_len", sql`char_length(body) between 1 and 280`)]
);

/**
 * Mention fan-out (v0.3 §1.2): one row per (post, mentioned player) — a corp
 * mention writes one per member. `seen_at` null = badges the Galaxy channel.
 */
export const commsMentions = pgTable(
  "comms_mentions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    messageId: bigint("message_id", { mode: "number" })
      .notNull()
      .references(() => galaxyMessages.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    seenAt: timestamp("seen_at", { withTimezone: true }),
  },
  (t) => [index("comms_mentions_unseen").on(t.playerId, t.seenAt), index("comms_mentions_message").on(t.messageId)]
);

/**
 * Hails (comms-hub v0.3 §2): direct text chat, ONE thread per pair per
 * season (galaxy). C7 reversed 2026-09-30. `player_a_id < player_b_id`
 * is the CHECK that makes the pair unique regardless of who hailed whom.
 * Per-side read markers give each captain their own unread count.
 */
export const hails = pgTable(
  "hails",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerAId: uuid("player_a_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    playerBId: uuid("player_b_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    lastReadAId: bigint("last_read_a_id", { mode: "number" }).notNull().default(0),
    lastReadBId: bigint("last_read_b_id", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    uniqueIndex("hails_pair").on(t.galaxyId, t.playerAId, t.playerBId),
    index("hails_by_a").on(t.playerAId, t.lastMessageAt),
    index("hails_by_b").on(t.playerBId, t.lastMessageAt),
    check("hails_ordered_pair", sql`player_a_id < player_b_id`),
  ]
);

export const hailMessages = pgTable(
  "hail_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    hailId: bigint("hail_id", { mode: "number" })
      .notNull()
      .references(() => hails.id, { onDelete: "cascade" }),
    authorPlayerId: uuid("author_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    handle: text("handle").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    hiddenBy: text("hidden_by"),
  },
  (t) => [index("hail_messages_thread").on(t.hailId, t.id), index("hail_messages_author").on(t.authorPlayerId, t.createdAt), check("hail_messages_body_len", sql`char_length(body) between 1 and 280`)]
);

/**
 * Blocks (v0.3 §5 S5): `player_id` never sees `blocked_player_id`'s Galaxy
 * posts and their hails don't reach either side. Silent — the blocked
 * captain is never told. Season-scoped by construction (player ids).
 */
export const playerBlocks = pgTable(
  "player_blocks",
  {
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    blockedPlayerId: uuid("blocked_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.blockedPlayerId] }), index("player_blocks_reverse").on(t.blockedPlayerId), check("player_blocks_not_self", sql`player_id <> blocked_player_id`)]
);

/**
 * Silences (comms-hub v0.3 §5 S8): a moderator stops a player posting on
 * EVERY chat surface until `until`. Revocable, audited, season-scoped by
 * the player id. The player is told when it ends; nobody else is told.
 */
export const chatSilences = pgTable(
  "chat_silences",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    until: timestamp("until", { withTimezone: true }).notNull(),
    reason: text("reason").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (t) => [index("chat_silences_active").on(t.playerId, t.until), index("chat_silences_galaxy").on(t.galaxyId, t.until)]
);

/** Moderation queue (meta-social spec §1: the report path v1 never had). */
export const moderationReports = pgTable(
  "moderation_reports",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    reporterPlayerId: uuid("reporter_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    /** What's being reported — corp chat is the launch surface; feeds join later. */
    kind: text("kind").notNull().default("corp_message"),
    corpMessageId: bigint("corp_message_id", { mode: "number" }),
    /**
     * `kind = "player_announcement"`: the outbox_events row that IS the post
     * (the feed item id the client reports). No FK — an admin delete removes
     * the event but the report and its frozen snapshot must survive it,
     * which is the whole point of keeping evidence.
     */
    outboxEventId: bigint("outbox_event_id", { mode: "number" }),
    /** Comms-hub v0.3 leg 6: Galaxy posts and hails join the queue. No FK — evidence outlives the row. */
    galaxyMessageId: bigint("galaxy_message_id", { mode: "number" }),
    hailMessageId: bigint("hail_message_id", { mode: "number" }),
    /** Frozen evidence: the message may be pruned/deleted before review. */
    snapshot: jsonb("snapshot").notNull().default({}),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("pending"), // pending | resolved
    resolution: text("resolution"),
    resolvedBy: text("resolved_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    index("moderation_reports_queue").on(t.status, t.id),
    index("moderation_reports_announcement").on(t.outboxEventId),
    // One report per player per announcement — "3 reports" must mean three
    // PEOPLE, not one person tapping three times. The DB owns the invariant.
    uniqueIndex("moderation_reports_one_per_reporter")
      .on(t.outboxEventId, t.reporterPlayerId)
      .where(sql`outbox_event_id is not null`),
    uniqueIndex("moderation_reports_one_per_reporter_galaxy")
      .on(t.galaxyMessageId, t.reporterPlayerId)
      .where(sql`galaxy_message_id is not null`),
    uniqueIndex("moderation_reports_one_per_reporter_hail")
      .on(t.hailMessageId, t.reporterPlayerId)
      .where(sql`hail_message_id is not null`),
    index("moderation_reports_galaxy_message").on(t.galaxyMessageId),
    index("moderation_reports_hail_message").on(t.hailMessageId),
    check("moderation_reason_len", sql`char_length(reason) between 1 and 500`),
  ]
);

/** Fleets (conflict spec §2): up to 3 same-corp ships strike as one. */
export const fleets = pgTable(
  "fleets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    corpId: uuid("corp_id")
      .notNull()
      .references(() => corps.id, { onDelete: "cascade" }),
    leaderPlayerId: uuid("leader_player_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("fleets_leader").on(t.leaderPlayerId)]
);

export const fleetMembers = pgTable(
  "fleet_members",
  {
    fleetId: uuid("fleet_id")
      .notNull()
      .references(() => fleets.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("fleet_members_pk").on(t.fleetId, t.playerId),
    // One fleet per player, galaxy-wide.
    uniqueIndex("fleet_members_one").on(t.playerId),
  ]
);

/** Bounties (conflict spec §7): player-posted escrow + faction heat. */
export const bounties = pgTable(
  "bounties",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    targetPlayerId: uuid("target_player_id").notNull(),
    source: text("source").notNull(), // 'player' | 'federation' | 'pirate_syndicate'
    postedByPlayerId: uuid("posted_by_player_id"),
    amount: bigint("amount", { mode: "number" }).notNull(),
    status: text("status").notNull().default("active"), // active | collected | expired | paid_off
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null = never expires (faction bounties). */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    collectedByPlayerId: uuid("collected_by_player_id"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    index("bounties_target").on(t.targetPlayerId, t.status),
    index("bounties_galaxy_status").on(t.galaxyId, t.status),
    // One live FACTION bounty per target per source (player bounties stack freely).
    uniqueIndex("bounties_faction_live").on(t.galaxyId, t.targetPlayerId, t.source)
      .where(sql`${t.status} = 'active' and ${t.source} != 'player'`),
    check("bounty_amount_pos", sql`${t.amount} > 0`),
  ]
);

/**
 * Faction bounty claims (walkthrough item 18 — v1 two-step restored): a PvP
 * win converts FACTION head money into a claim redeemed in person at the
 * issuing faction's registry (Federation at the Sector 0 stardock, Syndicate
 * at the pirate haven). Claims NEVER expire; player bounties still pay cash
 * at the kill.
 */
export const bountyClaims = pgTable(
  "bounty_claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    hunterPlayerId: uuid("hunter_player_id").notNull(),
    faction: text("faction").notNull(), // 'federation' | 'pirate'
    amount: bigint("amount", { mode: "number" }).notNull(),
    /** The head that carried the bounty — flavor for the registry ledger. */
    sourcePlayerId: uuid("source_player_id"),
    sourceHandle: text("source_handle"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null = unredeemed. No expiry column on purpose — claims keep. */
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  },
  (t) => [
    // The hot path: a hunter's unredeemed claims, per faction.
    index("bounty_claims_hunter_open").on(t.hunterPlayerId, t.faction).where(sql`${t.redeemedAt} is null`),
    index("bounty_claims_galaxy").on(t.galaxyId),
    check("bounty_claim_amount_pos", sql`${t.amount} > 0`),
  ]
);

/**
 * Mercenary retinue contracts (mercenaries & trader-interactions spec §2).
 * ONE per player — the player id IS the primary key, so "re-hiring replaces"
 * is an upsert, not a race. `ticksPaid` is the authority for the 48h hard cap
 * (a wall-clock expiry column would mirror maxContractTicks × the tick length
 * and drift the moment a season retunes either).
 */
export const mercContracts = pgTable(
  "merc_contracts",
  {
    playerId: uuid("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    /** Tier key from the `mercenaries` config (escort_wing | veteran_wing | elite_wing). */
    tierKey: text("tier_key").notNull(),
    /** Which line took the contract — flavor only; the stats mirror (§2.2). */
    faction: text("faction").notNull(), // 'federation' | 'pirate'
    hiredAt: timestamp("hired_at", { withTimezone: true }).notNull().defaultNow(),
    /** Wages collected so far — the contract dies at maxContractTicks. */
    ticksPaid: integer("ticks_paid").notNull().default(0),
    lastPaidAt: timestamp("last_paid_at", { withTimezone: true }),
  },
  (t) => [
    index("merc_contracts_galaxy").on(t.galaxyId),
    check("merc_contracts_faction_valid", sql`${t.faction} in ('federation', 'pirate')`),
    check("merc_contracts_ticks_nonneg", sql`${t.ticksPaid} >= 0`),
  ]
);

/**
 * Per-player, per-trader transaction ledger (spec §4.1): a trader is a stop,
 * not a port — three deals and they wave you off. Rows die with the player;
 * NPC rows are transient and swept by the lifecycle tick.
 */
export const npcTradeLedger = pgTable(
  "npc_trade_ledger",
  {
    npcId: uuid("npc_id").notNull(),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    transactions: integer("transactions").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("npc_trade_ledger_pk").on(t.npcId, t.playerId),
    check("npc_trade_ledger_count_nonneg", sql`${t.transactions} >= 0`),
  ]
);

/** Pre-rolled non-aggressive encounters awaiting commit-or-flee (conflict spec §6). */
export const pendingCombat = pgTable(
  "pending_combat",
  {
    playerId: uuid("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    npcId: uuid("npc_id").notNull(),
    seed: integer("seed").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /**
     * Telemetry (#333): the first decisive thing done with THIS contact
     * (NpcEncounterResolution). Null = nothing yet. Some resolutions leave the
     * row live (a fight the NPC survives, trader deals), so this is what keeps
     * npc_encounter_daily from counting one hail twice. Reset to null when a
     * new contact overwrites the row.
     */
    resolution: text("resolution"),
  }
);

export const combatLogs = pgTable(
  "combat_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id").notNull(),
    sectorNumber: integer("sector_number").notNull(),
    attackerPlayerId: uuid("attacker_player_id"),
    defenderPlayerId: uuid("defender_player_id"),
    npcId: uuid("npc_id"),
    kind: text("kind").notNull(), // pvp|pve|fleet|siege|planet|ambush (NPC-initiated; defender = the captain)
    outcome: jsonb("outcome").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("combat_galaxy_time").on(t.galaxyId, t.occurredAt)]
);

/** Unified ordnance model (design B7) — general area-denial with limits. */
export const deployables = pgTable(
  "deployables",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    ownerPlayerId: uuid("owner_player_id").notNull(),
    kind: text("kind").notNull(), // catalog row: mine|fighter|sentry|turret|buoy|cloak_field|beacon
    quantity: integer("quantity").notNull().default(1),
    deployedAt: timestamp("deployed_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [index("deployables_galaxy_sector").on(t.galaxyId, t.sectorNumber), check("deploy_qty_pos", sql`${t.quantity} > 0`)]
);

/**
 * Limpet trackers (2026-07-14 design) — ordnance-adjacent, own table: a row
 * is ONE limpet, planted (waiting in plantedSector) or attached (riding
 * target ship, lastKnownSector trailing its moves). Attached rows expire
 * (config hours after latch); planted rows wait indefinitely.
 *
 * #608: at most one attached row per (owner, target ship) — dual-latch from
 * the same planter on one hull is a DB invariant, not only app policy.
 */
export const limpets = pgTable(
  "limpets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    ownerPlayerId: uuid("owner_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    state: text("state").notNull().default("planted"), // planted|attached
    plantedSector: integer("planted_sector").notNull(),
    targetPlayerId: uuid("target_player_id").references(() => players.id, { onDelete: "cascade" }),
    targetShipId: uuid("target_ship_id").references(() => ships.id, { onDelete: "cascade" }),
    attachedAt: timestamp("attached_at", { withTimezone: true }),
    lastKnownSector: integer("last_known_sector"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("limpets_owner").on(t.galaxyId, t.ownerPlayerId),
    // Latch lookup: planted limpets waiting in a sector.
    index("limpets_planted_sector").on(t.galaxyId, t.plantedSector).where(sql`${t.state} = 'planted'`),
    // Track/sweep lookups by carrier.
    index("limpets_target_player").on(t.targetPlayerId).where(sql`${t.state} = 'attached'`),
    index("limpets_target_ship").on(t.targetShipId).where(sql`${t.state} = 'attached'`),
    // One planter → one live attachment per hull (#608).
    uniqueIndex("limpets_one_per_owner_ship")
      .on(t.ownerPlayerId, t.targetShipId)
      .where(sql`${t.state} = 'attached'`),
    check("limpets_state_valid", sql`${t.state} in ('planted', 'attached')`),
    // Attached rows carry the full latch record; planted rows carry none of
    // it. Attached expiresAt MAY be null: The Warrant (epic hull) plants
    // eternal trackers — expiry is decided at latch time.
    check(
      "limpets_attached_shape",
      sql`(${t.state} = 'planted' and ${t.targetPlayerId} is null and ${t.targetShipId} is null and ${t.attachedAt} is null and ${t.expiresAt} is null) or (${t.state} = 'attached' and ${t.targetPlayerId} is not null and ${t.targetShipId} is not null and ${t.attachedAt} is not null)`
    ),
  ]
);

/**
 * Sightings (#373 wanted-board last-seen): one row per player, written at
 * every ship ARRIVAL (move / warp destination / wormhole exit) — never from
 * a planet, never from a scan. Two pairs, because a cloaked arrival is
 * invisible to most viewers: `open*` = the latest arrival made uncloaked,
 * `cloaked*` = the latest arrival made cloaked. Readers pick with domain
 * `visibleSighting` + the one `seesThroughCloaks` rule.
 */
export const playerSightings = pgTable(
  "player_sightings",
  {
    playerId: uuid("player_id")
      .primaryKey()
      .references(() => players.id, { onDelete: "cascade" }),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    openSector: integer("open_sector"),
    openAt: timestamp("open_at", { withTimezone: true }),
    cloakedSector: integer("cloaked_sector"),
    cloakedAt: timestamp("cloaked_at", { withTimezone: true }),
  },
  (t) => [
    check("player_sightings_open_pair", sql`(${t.openSector} is null) = (${t.openAt} is null)`),
    check("player_sightings_cloaked_pair", sql`(${t.cloakedSector} is null) = (${t.cloakedAt} is null)`),
  ]
);

/**
 * Port informants (#374): a captain pays a port's barflies to report who
 * enters THAT sector for N hours — one named captain, or anyone (target
 * null). Rows simply lapse at expiresAt (readers filter on it).
 */
export const informants = pgTable(
  "informants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    ownerPlayerId: uuid("owner_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    portName: text("port_name").notNull(),
    targetPlayerId: uuid("target_player_id").references(() => players.id, { onDelete: "cascade" }),
    cost: integer("cost").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("informants_galaxy_sector").on(t.galaxyId, t.sectorNumber, t.expiresAt),
    index("informants_owner").on(t.ownerPlayerId, t.expiresAt),
    check("informants_cost_nonneg", sql`${t.cost} >= 0`),
    check("informants_window", sql`${t.expiresAt} > ${t.createdAt}`),
    check("informants_not_self", sql`${t.targetPlayerId} is null or ${t.targetPlayerId} <> ${t.ownerPlayerId}`),
  ]
);

/**
 * #364 lawful port stakes — "the silent partner". A lawful captain's stake in
 * one port: bought for `price` credits (burned — credit sink `port_stake`),
 * paid `shareBp`/10,000 of the port's 4h levy every tick (faucet
 * `port_stake_dividend`, carved out of the holder's levy). Per galaxy by
 * construction (ports and players are both galaxy rows; both cascade).
 * A pirate-side capture or a raze deletes the port's stakes (no refund).
 * One stake per player per port — the unique index is the invariant.
 */
export const portStakes = pgTable(
  "port_stakes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    portId: uuid("port_id")
      .notNull()
      .references(() => ports.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    price: bigint("price", { mode: "number" }).notNull(),
    /** The levy share this stake was sold with, in basis points (1,000 = 10%). Fixed at purchase. */
    shareBp: integer("share_bp").notNull(),
    dividendsEarned: bigint("dividends_earned", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastDividendAt: timestamp("last_dividend_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("port_stakes_port_player").on(t.portId, t.playerId),
    index("port_stakes_player").on(t.playerId),
    index("port_stakes_galaxy").on(t.galaxyId),
    check("port_stakes_price_nonneg", sql`${t.price} >= 0`),
    check("port_stakes_dividends_nonneg", sql`${t.dividendsEarned} >= 0`),
    check("port_stakes_share_range", sql`${t.shareBp} > 0 and ${t.shareBp} <= 10000`),
  ]
);

/**
 * Sector-watch alert spam gate (#414/#374): the last time `ownerPlayerId`
 * was told that `entrantPlayerId` entered `sectorNumber` — buoys and
 * informants share it, so one entry never buzzes its watcher twice.
 */
export const sectorWatchAlerts = pgTable(
  "sector_watch_alerts",
  {
    ownerPlayerId: uuid("owner_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    entrantPlayerId: uuid("entrant_player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    lastAlertAt: timestamp("last_alert_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.ownerPlayerId, t.sectorNumber, t.entrantPlayerId] })]
);

export const feedMessages = pgTable(
  "feed_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id"), // null = global
    playerId: uuid("player_id"), // null = public
    messageType: text("message_type").notNull(),
    category: text("category").notNull(),
    severity: text("severity").notNull().default("info"),
    message: text("message").notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    pinned: boolean("pinned").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("feed_galaxy_time").on(t.galaxyId, t.createdAt)]
);

/**
 * FCM registration tokens — grown up for the outbound push pipeline
 * (gap inventory #42/#43).
 *
 * This table SHIPPED EMPTY at S1.1 and stayed that way: nothing ever wrote to
 * it (`utilities.registerPush` wrote a second, parallel copy into the
 * `users.fcm_tokens` jsonb array instead), and the client's own registration
 * path has been a documented no-op since Phase 5b. Building the sender forced
 * the mirror to be resolved — THIS is the survivor and the only store the
 * pipeline reads. The losing column is left in place, unread and unwritten,
 * pending a verified drop (see the note on `users.fcmTokens`): dropping a
 * column that MIGHT hold live registrations is an irreversible production
 * operation, and it is worth one query to be sure first.
 *
 * WHY THE UNIQUE INDEX MOVED to `token` alone: an FCM registration is
 * globally unique to a device+app install. Keyed on `(user_id, token)`, a
 * phone handed to a second player would hold TWO live rows and receive the
 * first player's private alerts forever. Keyed on `token`, re-registering
 * moves the row and the old owner loses it — which is the correct and only
 * safe answer.
 */
export const pushTokens = pgTable(
  "push_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    /** 'android' | 'web' | 'ios' | 'unknown' (PushPlatform in @bbs/domain). */
    platform: text("platform").notNull().default("unknown"),
    /** Client build that registered it — triage for a platform-shaped outage. */
    appVersion: text("app_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Refreshed on every re-register: the app's own liveness signal. */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Last time FCM accepted a message for this token. */
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    /** Consecutive non-fatal failures; reset to 0 on success. */
    failureCount: integer("failure_count").notNull().default(0),
    /**
     * PARKED, NOT DELETED. A token that strikes out `tokenFailureThreshold`
     * times is skipped but kept, so a bad afternoon at Google is recoverable
     * by clearing a column instead of waiting for every phone in the field to
     * re-register. Only provably dead registrations (FCM `UNREGISTERED`) are
     * deleted outright.
     */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledReason: text("disabled_reason"),
  },
  (t) => [uniqueIndex("push_tokens_token").on(t.token), index("push_tokens_user").on(t.userId)]
);

/**
 * The push send ledger — the state coalescing and the hourly ceiling read.
 *
 * Deliberately NOT the outbox: the outbox records what HAPPENED in the world,
 * this records what we DID ABOUT IT. Conflating them would make "how many
 * notifications did this player actually get" unanswerable, which is the
 * first question anyone asks about a push pipeline.
 *
 * Keyed on `user_id`, not `player_id`: a phone belongs to an ACCOUNT, not to
 * a season enrollment, so leaving and rejoining a season must not hand a
 * player a fresh notification quota.
 */
export const pushSends = pgTable(
  "push_sends",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The rule's grouping key — what the 15-minute window measures over. */
    collapseKey: text("collapse_key").notNull(),
    eventType: text("event_type").notNull(),
    /** The outbox row that caused it. */
    outboxEventId: bigint("outbox_event_id", { mode: "number" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    tokensAttempted: integer("tokens_attempted").notNull().default(0),
    tokensDelivered: integer("tokens_delivered").notNull().default(0),
    /** True when the config had `dryRun` on: decided and ledgered, never sent. */
    dryRun: boolean("dry_run").notNull().default(false),
  },
  (t) => [index("push_sends_user_time").on(t.userId, t.sentAt)]
);

/** Navigation beacons — public messages left in space (one per player per sector). */
export const navBeacons = pgTable(
  "nav_beacons",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id").notNull(),
    sectorNumber: integer("sector_number").notNull(),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("beacon_one_per_player_sector").on(t.playerId, t.galaxyId, t.sectorNumber),
    index("beacons_by_sector").on(t.galaxyId, t.sectorNumber),
  ]
);

/**
 * Feed reactions (meta-social spec §4: "keep v1's five, per-player dedup").
 *
 * The subject is an `outbox_events` row — the same id the client already
 * carries as the feed item's id, and the same substrate announcements use.
 * The FK cascades: a pruned or admin-deleted event takes its reactions with
 * it, because a count on a story nobody can read is garbage, not evidence
 * (the opposite of `moderation_reports`, which deliberately outlives its post).
 *
 * The unique index IS the dedup rule, and it is per (event, player, TYPE):
 * one player may hold several reactions on one story — v1's model — but never
 * the same one twice.
 */
export const feedReactions = pgTable(
  "feed_reactions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    eventId: bigint("event_id", { mode: "number" })
      .notNull()
      .references(() => outboxEvents.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    /** One of FEED_REACTION_TYPES (@bbs/domain) — validated at the edge. */
    reactionType: text("reaction_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("feed_reactions_one_per_player_type").on(t.eventId, t.playerId, t.reactionType),
    // The aggregate read: counts for a page of feed events in one grouped scan.
    index("feed_reactions_by_event").on(t.eventId),
    // "What did I react to on this page" — the second half of the hydrate.
    index("feed_reactions_mine").on(t.playerId, t.eventId),
  ]
);

/**
 * #382 bank bond pool (bank spec §3/§6.1) — one row per galaxy. The pool's
 * ONLY income is a slice of existing sinks (bank_config.poolFeedBps, fed in
 * the same transaction as the sink by recordCreditFlow) plus early-redemption
 * fees; its only outgo is bond yield. The bank never mints: the CHECKs make a
 * negative pool or an untraceable payout a rejected write, not a bug report.
 * The residual burns at season end (`total_burned`) — it was sink money.
 */
export const bankPool = pgTable(
  "bank_pool",
  {
    galaxyId: text("galaxy_id")
      .primaryKey()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    balance: bigint("balance", { mode: "number" }).notNull().default(0),
    /** Σ credits ever fed in (sink slices + early fees). */
    totalIn: bigint("total_in", { mode: "number" }).notNull().default(0),
    /** Σ bond yield ever paid out. */
    totalPaid: bigint("total_paid", { mode: "number" }).notNull().default(0),
    /** Σ residual burned at season end. */
    totalBurned: bigint("total_burned", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("bank_pool_balance_nonneg", sql`${t.balance} >= 0`),
    check("bank_pool_totals_nonneg", sql`${t.totalIn} >= 0 and ${t.totalPaid} >= 0 and ${t.totalBurned} >= 0`),
    // Every credit out was a credit in: the balance IS the running ledger.
    check("bank_pool_ledger", sql`${t.balance} = ${t.totalIn} - ${t.totalPaid} - ${t.totalBurned}`),
  ]
);

/**
 * #382 bank bonds — a captain's locked bank credits. `status`:
 *   active          principal locked, nothing paid yet
 *   matured         principal returned EXACTLY + yield (≤ cap, ≤ pool share)
 *   redeemed        early (or on leaving the season): principal − fee back, yield forfeited
 *   season_settled  season end: principal returned + accrued yield
 *   forfeited       console reset wiped the captain (principal burned under admin_reset)
 */
export const bankBonds = pgTable(
  "bank_bonds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    principal: bigint("principal", { mode: "number" }).notNull(),
    /** Yield cap fixed at purchase, basis points of principal. */
    yieldCapBps: integer("yield_cap_bps").notNull(),
    status: text("status").notNull().default("active"),
    purchasedAt: timestamp("purchased_at", { withTimezone: true }).notNull().defaultNow(),
    maturesAt: timestamp("matures_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    yieldPaid: bigint("yield_paid", { mode: "number" }).notNull().default(0),
    principalReturned: bigint("principal_returned", { mode: "number" }).notNull().default(0),
    feePaid: bigint("fee_paid", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    index("bank_bonds_galaxy_status").on(t.galaxyId, t.status, t.maturesAt),
    index("bank_bonds_player").on(t.playerId, t.status),
    check("bank_bonds_status", sql`${t.status} in ('active','matured','redeemed','season_settled','forfeited')`),
    check("bank_bonds_principal_pos", sql`${t.principal} > 0`),
    check("bank_bonds_cap_range", sql`${t.yieldCapBps} >= 0 and ${t.yieldCapBps} <= 10000`),
    check("bank_bonds_amounts_nonneg", sql`${t.yieldPaid} >= 0 and ${t.principalReturned} >= 0 and ${t.feePaid} >= 0`),
    check("bank_bonds_term", sql`${t.maturesAt} > ${t.purchasedAt}`),
    // Yield never exceeds the cap the bond was sold with.
    check("bank_bonds_yield_cap", sql`${t.yieldPaid} * 10000 <= ${t.principal} * ${t.yieldCapBps}`),
    check("bank_bonds_settled", sql`(${t.status} = 'active') = (${t.settledAt} is null)`),
    check(
      "bank_bonds_active_untouched",
      sql`${t.status} <> 'active' or (${t.yieldPaid} = 0 and ${t.principalReturned} = 0 and ${t.feePaid} = 0)`
    ),
    // Principal comes back EXACTLY at maturity / season end.
    check(
      "bank_bonds_principal_exact",
      sql`${t.status} not in ('matured','season_settled') or (${t.principalReturned} = ${t.principal} and ${t.feePaid} = 0)`
    ),
    check(
      "bank_bonds_early",
      sql`${t.status} <> 'redeemed' or (${t.yieldPaid} = 0 and ${t.principalReturned} + ${t.feePaid} = ${t.principal})`
    ),
    check(
      "bank_bonds_forfeit",
      sql`${t.status} <> 'forfeited' or (${t.yieldPaid} = 0 and ${t.principalReturned} = 0 and ${t.feePaid} = 0)`
    ),
  ]
);

/**
 * Luxury catalog purchases (#380) that live on the CAPTAIN — full-hold cloak,
 * forged credentials, starbase hull-swap bay. (The second module slot lives
 * on the hull row's `upgrades.extraModule`, so it follows that hull.)
 *
 * Season-scoped by construction: rows hang off this season's player row and
 * cascade with it. Expired timed rows stay as the purchase history.
 */
export const playerLuxuries = pgTable(
  "player_luxuries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    itemKey: text("item_key").notNull(),
    price: bigint("price", { mode: "number" }).notNull(),
    /** Forged credentials: THE Stardock the papers clear. Null for every other item. */
    portId: uuid("port_id").references(() => ports.id, { onDelete: "cascade" }),
    /** Timed items' end; null = lasts the season (hull-swap bay). */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("player_luxuries_player").on(t.playerId, t.itemKey),
    // One bay per captain per season.
    uniqueIndex("player_luxuries_one_bay").on(t.playerId).where(sql`${t.itemKey} = 'hull_swap_bay'`),
    check("player_luxuries_item_key", sql`${t.itemKey} in ('full_hold_cloak','forged_credentials','hull_swap_bay')`),
    check("player_luxuries_price_pos", sql`${t.price} > 0`),
    // Shape per item: credentials name a port; the bay alone never expires.
    check(
      "player_luxuries_shape",
      sql`((${t.itemKey} = 'forged_credentials') = (${t.portId} is not null)) and ((${t.itemKey} = 'hull_swap_bay') = (${t.expiresAt} is null))`
    ),
  ]
);

/**
 * dominion_accruals — Dominion (#390): what each captain's developed ground
 * earned on one 4h world tick. Written by the world tick (@bbs/jobs
 * runDominionAccrual) — one row per captain with points > 0 per boundary,
 * and the (galaxy, player, boundary) primary key makes a re-run of the same
 * tick a no-op (idempotent per tick). Season total = Σ points; the recent
 * board = Σ over the last N days of boundaries. Holdings are counts only —
 * no sector, no planet id: hidden planets (#338) score without a trace of
 * where they are.
 */
export const dominionAccruals = pgTable(
  "dominion_accruals",
  {
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    /** The cycle boundary this accrual belongs to (getCycleBoundary). */
    boundaryAt: timestamp("boundary_at", { withTimezone: true }).notNull(),
    points: bigint("points", { mode: "number" }).notNull(),
    ports: integer("ports").notNull().default(0),
    planets: integer("planets").notNull().default(0),
    structureLevels: integer("structure_levels").notNull().default(0),
    starbases: integer("starbases").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.galaxyId, t.playerId, t.boundaryAt] }),
    // Boards: one galaxy's whole season / its recent window.
    index("dominion_accruals_galaxy_boundary").on(t.galaxyId, t.boundaryAt),
    check("dominion_accruals_points_pos", sql`${t.points} > 0`),
    check(
      "dominion_accruals_holdings_nonneg",
      sql`${t.ports} >= 0 and ${t.planets} >= 0 and ${t.structureLevels} >= 0 and ${t.starbases} >= 0`
    ),
  ]
);
