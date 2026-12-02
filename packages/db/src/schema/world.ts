/**
 * The world — galaxies and everything generated into them.
 * Encodes the 2026-07-06 design review: ONE canonical region enum (kills the
 * v1 split-brain), hybrid-market anchors + live stock on ports, port
 * capture-and-hold ownership, tiered starports as port archetypes, drifting
 * hazards, named persistent NPCs, wormholes as a transit network.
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
  smallint,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** THE canonical region set (generator vocabulary won — design review B1). */
export const region = pgEnum("region", [
  "fed_core",
  "fed_space",
  "inner",
  "middle",
  "outer",
  "outer_rim",
]);

export const territory = pgEnum("territory", ["federation", "pirate", "unincorporated"]);

export const galaxyStatus = pgEnum("galaxy_status", ["generating", "active", "ending", "archived"]);

export const galaxies = pgTable("galaxies", {
  id: text("id").primaryKey(), // human-readable slug (matches season)
  name: text("name").notNull(),
  status: galaxyStatus("status").notNull().default("generating"),
  /** Worker sweep lease (worker generation): atomic claim, refreshed per pass. */
  generationClaimedAt: timestamp("generation_claimed_at", { withTimezone: true }),
  sectorCount: integer("sector_count").notNull(),
  seed: text("seed").notNull(),
  pvpEnabled: boolean("pvp_enabled").notNull().default(true),
  /** Per-galaxy config overrides (xp multiplier, feature toggles…). */
  config: jsonb("config").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sectors = pgTable(
  "sectors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    number: integer("number").notNull(), // 0 = center; ordered by distance
    gridX: integer("grid_x").notNull(),
    gridY: integer("grid_y").notNull(),
    region: region("region").notNull(),
    territory: territory("territory").notNull().default("unincorporated"),
    safeZone: boolean("safe_zone").notNull().default(false),
    /**
     * Player-bestowed display name (season insignia: an unspent
     * cartographers_mark buys one of these, e.g. "Sector 1832 · Vega's Folly").
     * Burns with the galaxy like everything else here.
     */
    playerName: text("player_name"),
    namedByPlayerId: uuid("named_by_player_id"),
  },
  (t) => [uniqueIndex("sectors_galaxy_number").on(t.galaxyId, t.number), index("sectors_galaxy_region").on(t.galaxyId, t.region)]
);

export const sectorLinks = pgTable(
  "sector_links",
  {
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    fromSector: integer("from_sector").notNull(),
    toSector: integer("to_sector").notNull(),
  },
  (t) => [uniqueIndex("links_unique").on(t.galaxyId, t.fromSector, t.toSector), index("links_from").on(t.galaxyId, t.fromSector)]
);

/**
 * Port archetypes — catalog-driven (game_config carries per-archetype bands,
 * tax, sell-side commodity lists, restock rates). Starports are archetypes
 * too (tiered: capitals + rim outposts — design B6).
 */
export const ports = pgTable(
  "ports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    name: text("name").notNull(),
    archetype: text("archetype").notNull(), // FK-by-convention into game_config catalog
    /** Capture-and-hold (design C2): null = neutral/NPC-run. */
    ownerCorpId: uuid("owner_corp_id"),
    capturedAt: timestamp("captured_at", { withTimezone: true }),
    /**
     * Row-level provenance for the current hold (audit): WHICH captain took
     * this port for the corp, and what the corp was called at the time.
     *
     * `owner_corp_id` deliberately carries no FK — corps are hard-deleted on
     * dissolve, and a FK would either block the dissolve or null the column,
     * either way losing the history. `owner_corp_name` is the snapshot that
     * survives that deletion.
     *
     * The handle is denormalized ALONGSIDE the id (the pooled_ships
     * donor_player_id/donor_handle pattern) on purpose: handles are MUTABLE
     * (identity.renameCaptain rewrites players.handle in place) and REUSABLE
     * (the handle unique index is partial on `left_at IS NULL`, so a departed
     * captain frees their name). The id answers "who", the snapshot answers
     * "what did the feed/console say at the time" — neither replaces the
     * other, so do NOT "clean up the duplication".
     *
     * All three are cleared wherever the hold ends (release, raze,
     * delinquency revert, admin clear-owner) — the permanent record of the
     * capture lives in the outbox event and game_log.
     */
    capturedByPlayerId: uuid("captured_by_player_id"),
    capturedByHandle: text("captured_by_handle"),
    ownerCorpName: text("owner_corp_name"),
    /** Structural state for siege/destroy/respawn. */
    destroyed: boolean("destroyed").notNull().default(false),
    respawnAt: timestamp("respawn_at", { withTimezone: true }),
    /** Capture-and-hold defense state (conflict spec §3). */
    garrison: integer("garrison").notNull().default(0),
    garrisonShields: integer("garrison_shields").notNull().default(0),
    garrisonSeeded: boolean("garrison_seeded").notNull().default(false),
    capturableUntil: timestamp("capturable_until", { withTimezone: true }),
    /**
     * #360: when this port was last razed. A razed port respawns at the next
     * boundary but cannot be razed AGAIN until lastRazedAt + razeLockDays —
     * razing was farmable every 4h. Survives the respawn on purpose.
     */
    lastRazedAt: timestamp("last_razed_at", { withTimezone: true }),
    delinquentTicks: smallint("delinquent_ticks").notNull().default(0),
    services: jsonb("services").notNull().default([]),
    flags: jsonb("flags").notNull().default({}),
  },
  (t) => [index("ports_galaxy_sector").on(t.galaxyId, t.sectorNumber)]
);

/**
 * Hybrid market (design A1/A2): the ANCHOR comes from the archetype catalog;
 * live stock swings price ±band% around it; drift-to-baseline restock per tick.
 */
/** Per-player per-port attack cooldown (spec §3.1: 1h). */
export const portAttacks = pgTable(
  "port_attacks",
  {
    portId: uuid("port_id")
      .notNull()
      .references(() => ports.id, { onDelete: "cascade" }),
    playerId: uuid("player_id").notNull(),
    lastAttackAt: timestamp("last_attack_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("port_attacks_pk").on(t.portId, t.playerId)]
);

export const portStock = pgTable(
  "port_stock",
  {
    portId: uuid("port_id")
      .notNull()
      .references(() => ports.id, { onDelete: "cascade" }),
    commodity: text("commodity").notNull(), // catalog row (designed-for-N)
    /** Whether this archetype SELLS the commodity here (buys stay open). */
    sells: boolean("sells").notNull().default(true),
    stock: integer("stock").notNull().default(0),
    baselineStock: integer("baseline_stock").notNull(),
    maxStock: integer("max_stock").notNull(),
    /** Anchor prices resolved from catalog at generation (denormalized for reads). */
    anchorBuy: integer("anchor_buy").notNull(),
    anchorSell: integer("anchor_sell").notNull(),
    /** Trade pressure carried over from v1's reworked per-unit model. */
    pressure: bigint("pressure", { mode: "number" }).notNull().default(0),
    /** Last trade touching this row — pressure decays only on idle ticks (spec §5). */
    lastTradeAt: timestamp("last_trade_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("port_stock_pk").on(t.portId, t.commodity),
    check("stock_bounds", sql`${t.stock} >= 0 AND ${t.stock} <= ${t.maxStock}`),
  ]
);

export const planets = pgTable(
  "planets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    name: text("name").notNull(),
    planetType: text("planet_type").notNull(),
    /** Owner is a player (per-season identity); corp-internal transfer only (design B3). */
    ownerPlayerId: uuid("owner_player_id"),
    /** When this planet was FIRST claimed out of the wild. Never re-stamped. */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /**
     * How the CURRENT owner came to hold this planet (audit provenance).
     *
     * `claimed_at` alone used to be the only timestamp on the row, and
     * transfer/capture left it untouched — so a planet that had changed
     * hands reported the ORIGINAL claim time beside the CURRENT owner, and
     * timestamp-matching that against the PlanetClaimed event named the
     * wrong captain, confidently. These three are stamped by all three
     * acquisition paths (claim, transfer, capture) and cleared when the
     * planet returns to the wild.
     */
    acquiredAt: timestamp("acquired_at", { withTimezone: true }),
    acquiredFromPlayerId: uuid("acquired_from_player_id"),
    acquiredVia: text("acquired_via"), // 'claim' | 'transfer' | 'capture'
    truceUntil: timestamp("truce_until", { withTimezone: true }),
    population: integer("population").notNull().default(0),
    populationCap: integer("population_cap").notNull().default(500),
    /** Commodity stores (jsonb keyed by commodity — designed-for-N). */
    storage: jsonb("storage").notNull().default({}),
    /**
     * Weighted-average acquisition cost per commodity in `storage`.
     *
     * Storage used to be a pure quantity map, so a deposit destroyed the
     * cargo's cost basis and a withdrawal handed back units at avgCost 0 —
     * a round trip through a planet turned a 1,153-credit LOSS into a
     * reported +3,691 profit. Players plan routes off that number.
     *
     * Planet PRODUCTION legitimately enters at cost 0 (it was grown, not
     * bought), so a planet that both produces and warehouses purchased goods
     * blends the two, which is the honest answer for a fungible pile.
     */
    storageCost: jsonb("storage_cost").notNull().default({}),
    storageCap: integer("storage_cap").notNull().default(2000),
    garrison: integer("garrison").notNull().default(0),
    /**
     * Planet armory torpedoes (#376): barracks-built, loaded onto a landed
     * ship via planets.loadArmory. A plain column (not jsonb): two fixed
     * ordnance kinds, and fighters already live in `garrison`. The cap is
     * config × barracks level, so only the floor can be a CHECK.
     */
    armoryTorps: integer("armory_torps").notNull().default(0),
    /** Structure levels: warehouse/habitat/factory/shield/barracks/citadel. */
    structures: jsonb("structures").notNull().default({}),
    isStarbase: boolean("is_starbase").notNull().default(false),
    /**
     * Starbase credit vault (walkthrough item 23): owner-only, unlimited,
     * wallet↔vault only. NOT lootable/seizable — but it rides the planet row,
     * so capture transfers it intact (v1 doctrine).
     */
    vaultCredits: bigint("vault_credits", { mode: "number" }).notNull().default(0),
    /** Starbase item vault — consumable inventory items only (jsonb key → qty). */
    vaultItems: jsonb("vault_items").notNull().default({}),
    /** Production staging (v1 dailyOutput → collect moves it into storage). */
    dailyOutput: jsonb("daily_output").notNull().default({}),
    productionReady: boolean("production_ready").notNull().default(false),
    nextTick: timestamp("next_tick", { withTimezone: true }),
  },
  (t) => [
    index("planets_galaxy_sector").on(t.galaxyId, t.sectorNumber),
    index("planets_owner").on(t.ownerPlayerId),
    check("vault_credits_nonneg", sql`${t.vaultCredits} >= 0`),
    check("armory_torps_nonneg", sql`${t.armoryTorps} >= 0`),
    // The acquisition vocabulary is an invariant, not a convention.
    check("planet_acquired_via_enum", sql`${t.acquiredVia} is null or ${t.acquiredVia} in ('claim','transfer','capture')`),
  ]
);

export const stations = pgTable("stations", {
  id: uuid("id").primaryKey().defaultRandom(),
  galaxyId: text("galaxy_id")
    .notNull()
    .references(() => galaxies.id, { onDelete: "cascade" }),
  sectorNumber: integer("sector_number").notNull(),
  stationType: text("station_type").notNull(), // defense | repair | research (research WIRED per B6)
  level: smallint("level").notNull().default(1),
  shields: integer("shields").notNull().default(0),
});

/** Landmarks as DESTINATIONS (design B2): named uniques, depletable loot. */
export const landmarks = pgTable(
  "landmarks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    landmarkType: text("landmark_type").notNull(), // catalog row
    name: text("name").notNull(),
    unique: boolean("unique").notNull().default(false),
    /** Depletable/contested loot budget (null = classic per-player cooldown). */
    lootBudget: integer("loot_budget"),
    effects: jsonb("effects").notNull().default([]), // WIRED, not flavor (B2)
  },
  (t) => [index("landmarks_galaxy").on(t.galaxyId)]
);

/** Hazards drift seasonally (design B4) — position is mutable state. */
export const hazards = pgTable(
  "hazards",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    sectorNumber: integer("sector_number").notNull(),
    hazardType: text("hazard_type").notNull(),
    damage: integer("damage").notNull().default(0),
    triggerChance: integer("trigger_chance_pct").notNull().default(100),
    drifts: boolean("drifts").notNull().default(false),
  },
  (t) => [index("hazards_galaxy_sector").on(t.galaxyId, t.sectorNumber)]
);

/** Wormholes as a transit network (design B5): guaranteed core↔rim bridges. */
export const wormholes = pgTable("wormholes", {
  id: uuid("id").primaryKey().defaultRandom(),
  galaxyId: text("galaxy_id")
    .notNull()
    .references(() => galaxies.id, { onDelete: "cascade" }),
  name: text("name"),
  fromSector: integer("from_sector").notNull(),
  toSector: integer("to_sector").notNull(),
  bidirectional: boolean("bidirectional").notNull().default(true),
  stable: boolean("stable").notNull().default(true),
  /** Player-built capstone wormholes decay (null = permanent generated). */
  usesRemaining: integer("uses_remaining"),
  builtByPlayerId: uuid("built_by_player_id"),
});

/**
 * NPCs — named persistents (design B8) AND the transient encounter crowd
 * (living-world lite): transients age out on a TTL and wander in the galaxy
 * tick; named ones roam their region band, immune to despawn.
 */
export const npcs = pgTable(
  "npcs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id")
      .notNull()
      .references(() => galaxies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    npcType: text("npc_type").notNull(), // PIRATE | TRADER | PATROL
    tier: smallint("tier").notNull(),
    sectorNumber: integer("sector_number").notNull(),
    stats: jsonb("stats").notNull(), // fighters/shields/torps/basePower/escape
    bounty: bigint("bounty", { mode: "number" }).notNull().default(0),
    alive: boolean("alive").notNull().default(true),
    killedByPlayerId: uuid("killed_by_player_id"),
    killedAt: timestamp("killed_at", { withTimezone: true }),
    /** Named roster NPCs: despawn-immune, roam-confined, once-per-season kills. */
    named: boolean("named").notNull().default(false),
    /** Epithet for feed copy — "the Warlord", "Fleet Admiral". Named only. */
    title: text("title"),
    /** NamedNpcBehavior (domain): roamRegions/rumorFrequency/alwaysAmbush/contrabandDrop. */
    behavior: jsonb("behavior").notNull().default({}),
    /** Traveling traders: the port sector they are BFS-walking toward (dock = despawn). */
    destinationSector: integer("destination_sector"),
    /** Transient TTL basis for the galaxy-tick despawn sweep. */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("npcs_galaxy_alive").on(t.galaxyId, t.alive)]
);

/** Player-built trading posts — passive commerce on owned planets. */
export const tradingPosts = pgTable(
  "trading_posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    galaxyId: text("galaxy_id").notNull(),
    planetId: uuid("planet_id")
      .notNull()
      .references(() => planets.id, { onDelete: "cascade" }),
    level: integer("level").notNull().default(1),
    /** Commodity stock awaiting passive sale. */
    stock: jsonb("stock").notNull().default({}),
    /** Accrued sale proceeds awaiting owner collection (rob target). */
    accruedCredits: integer("accrued_credits").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("tp_one_per_planet").on(t.planetId), index("tp_by_galaxy").on(t.galaxyId)]
);
