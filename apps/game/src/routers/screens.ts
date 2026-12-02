/**
 * S2 anchor queries — the composite per-screen hydrators the port plan §2
 * names, mirroring v1's getScreenData pattern: one round trip per screen.
 * Read-only; every piece reuses existing repos.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, desc, eq, gt, inArray, isNull, or, sql as dsql } from "drizzle-orm";
import { bounties, corps, feedPins, outboxEvents, planets, players, ports, ships, type Db } from "@bbs/db";
import { rankTrack, router, type CargoVolumes } from "@bbs/contracts";
import {
  BOOSTER_COVERAGE,
  EVENT_ITEM_REGISTRY,
  FEED_EVENT_TYPES,
  FEED_HIGHLIGHT_EVENT_TYPES,
  PERMANENT_EQUIP_SLOTS,
  ROLE_BRANCHES,
  ROLE_DRIVING_STATS,
  alignmentTier,
  bucketedCredits,
  commodityVolumes,
  effectiveHoldsOf,
  factionSideOf,
  getCycleBoundary,
  provisionUnitPrice,
  roleTierFor,
  seasonScore,
  type RoleBranch,
  type RolesConfig,
} from "@bbs/domain";
import { DockingError, surrenderFactionAt } from "../repos/docking.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { dominionBoards, dominionTotals, warrantAmountNow } from "@bbs/jobs";
import { getSeasonScoringConfig } from "../repos/config.js";
import { getBountyConfig, getMarketCatalog, getRolesConfig, getShipCatalog, getSmugglingConfig, getTurnCosts, ConfigError, getSeasonChatConfig } from "../repos/config.js";
import { INTEL } from "../repos/portServices.js";
import { getIdentityConfig, toIdentityWire } from "../repos/captainIdentity.js";
import { getSectorView } from "../repos/nav.js";
import { listShips, normalizeTech, maxStatsFor } from "../repos/ship.js";
import { getPortInfo } from "../repos/trade.js";
import { reactionsForEvents } from "../repos/feedReactions.js";
import { listGalaxyMessages, postingRules } from "../repos/chat.js";
import { activeSilence } from "../repos/moderation.js";
import { redactPlanetLocations } from "../repos/planetPrivacy.js";

// ── Leaderboard wire shape ─────────────────────────────────────────────────
/** The ONLY player columns a leaderboard needs — nothing else is selected. */
const LEADERBOARD_COLUMNS = {
  id: players.id,
  handle: players.handle,
  level: players.level,
  xp: players.xp,
  credits: players.credits,
  bankCredits: players.bankCredits,
  corpId: players.corpId,
  stats: players.stats,
  // Server-side only: drives the rank-title track; the raw score never crosses.
  alignment: players.alignment,
};
type LeaderRow = {
  id: string;
  handle: string;
  level: number;
  xp: number;
  credits: number;
  bankCredits: number;
  corpId: string | null;
  stats: unknown;
  alignment: number;
};

const LEADERBOARD_OUTPUT = z.object({
  category: z.string(),
  players: z.array(
    z.object({
      playerId: z.string(),
      handle: z.string(),
      level: z.number(),
      score: z.number(),
      secondaryScore: z.number().nullable(),
      isMe: z.boolean(),
      // W1b (additive): the rank title on the captain's alignment track,
      // the track itself (the ±300 band — never the raw score), Legend rank.
      rankTitle: z.string(),
      rankTrack,
      paragon: z.number().int(),
    })
  ),
  corps: z.array(
    z.object({
      corpId: z.string(),
      corpName: z.string(),
      score: z.number(),
      members: z.number(),
      // Dominion boards (additive): the other window's total.
      secondaryScore: z.number().nullable().optional(),
    })
  ),
  /**
   * What `score` means on this board (additive). `seasonScore` = the one
   * season score (#386) on a galaxy whose pinned rules use it; `xp` = the
   * classic overall board; `dominion` = Dominion points. Absent on the
   * plain category boards — clients keep their per-category formatting.
   */
  scoreKind: z.enum(["xp", "seasonScore", "dominion"]).optional(),
  /** Dominion boards: is Dominion counting toward awards + the season score here (false = preview)? */
  dominionCounts: z.boolean().optional(),
});

/**
 * "Your Recent Highlights" bounds (gap #29) — v1's week-long search window,
 * and a hard cap because the client renders one card and a highlights reel
 * of forty is just the feed again.
 */
const HIGHLIGHT_WINDOW_MS = 7 * 24 * 3_600_000;
const MAX_FEED_HIGHLIGHTS = 5;

async function requirePlayer(db: Db, userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

// ── Specialization card (meta-social §6, v2.0.7) — display strings only. ────
// The DERIVATION stays in @bbs/domain (roleTierFor + the roles config); these
// are the v1 #1253 card labels the ShipScreen renders verbatim.
const ROLE_LABELS: Record<RoleBranch, string> = {
  trader: "Trader",
  smuggler: "Smuggler",
  fighter: "Fighter",
  explorer: "Explorer",
};
const ROLE_TIER_LABELS = ["Novice", "Adept", "Expert", "Master", "Elite"] as const;

/** Per-tier perk value from the roles config (mirrors the domain perk fns, which take stats not tiers). */
function rolePerkValue(config: RolesConfig, branch: RoleBranch, tier: number): number {
  switch (branch) {
    case "trader":
      return Math.min(config.trader.taxReductionCap, tier * config.trader.taxReductionPerTier);
    case "smuggler":
      return Math.min(config.smuggler.scanReductionCap, tier * config.smuggler.scanReductionPerTier);
    case "fighter":
      return Math.min(config.fighter.combatBonusCap, tier * config.fighter.combatBonusPerTier);
    case "explorer":
      return tier === 0 ? 0 : (config.explorer.warpTurnDiscountByTier[tier - 1] ?? 0);
  }
}

/** The full Specialization-card profile: all four branch ranks + the primary. */
function buildRoleProfile(player: PlayerRow, config: RolesConfig) {
  const stats = (player.stats ?? {}) as Record<string, number>;
  const ranks = ROLE_BRANCHES.map((branch) => {
    const statValue = stats[ROLE_DRIVING_STATS[branch]] ?? 0;
    const thresholds = config[branch].thresholds;
    const tier = roleTierFor(thresholds, statValue);
    return {
      branch,
      label: ROLE_LABELS[branch],
      statValue,
      tier,
      tierLabel: tier > 0 ? ROLE_TIER_LABELS[tier - 1] : null,
      perkValue: rolePerkValue(config, branch, tier),
      nextThreshold: tier >= thresholds.length ? null : thresholds[tier]!,
    };
  });
  let primary: RoleBranch | null = null;
  let bestTier = 0;
  for (const r of ranks) {
    if (r.tier > bestTier) {
      bestTier = r.tier;
      primary = r.branch;
    }
  }
  return { ranks, primary };
}

// ── Special Items card (events C4, v2.0.7) — the player's event inventory. ──
// Registry metadata lives ONLY in @bbs/domain (EVENT_ITEM_REGISTRY); this
// joins it against the player's jsonb columns so clients never mirror it.
function describeEventItem(effect: (typeof EVENT_ITEM_REGISTRY)[number]["effect"]): string {
  switch (effect.kind) {
    case "grantTurns":
      return `Grants +${effect.turns} turns (cap-aware).`;
    case "booster":
      return `+${Math.round(effect.pct * 100)}% ${BOOSTER_COVERAGE[effect.stat]} for ${effect.hours}h.`;
    case "grantInventory":
      return `Adds ${effect.quantity} ${effect.itemKey.replace(/_/g, " ")}${effect.quantity === 1 ? "" : "s"} to your inventory.`;
    case "shipModule":
      return "Equippable ship module — stat bonuses apply while equipped.";
    case "shipHull":
      return "Equippable hull plating — stat bonuses apply while equipped.";
    case "cosmetic":
      return "Cosmetic unlock.";
  }
}

function buildEventInventory(player: PlayerRow) {
  const inventory = (player.inventory ?? {}) as Record<string, number>;
  const equipped = (player.equippedEventItems ?? []) as string[];
  const cosmeticsOwned = (player.cosmetics ?? {}) as Record<string, string[]>;
  const items = EVENT_ITEM_REGISTRY.filter((i) => i.tier === "consumable" || i.tier === "permanent")
    .map((i) => ({
      id: i.id,
      name: i.name,
      description: describeEventItem(i.effect),
      tier: i.tier,
      rarity: i.rarity,
      activatable: i.activatable,
      quantity: inventory[i.id] ?? 0,
      equipped: equipped.includes(i.id),
      statBonuses: i.effect.kind === "shipModule" || i.effect.kind === "shipHull" ? i.effect.bonuses : null,
    }))
    .filter((i) => i.quantity > 0 || i.equipped);
  const cosmetics = EVENT_ITEM_REGISTRY.filter(
    (i) => i.effect.kind === "cosmetic" && (cosmeticsOwned[`${i.effect.slot}s`] ?? []).includes(i.effect.value)
  ).map((i) => ({ id: i.id, name: i.name, rarity: i.rarity }));
  return {
    items,
    cosmetics,
    /** Raw { xp?: {pct, expiresAt}, credit?: {…} } — pct is a FRACTION, expiresAt ISO. */
    boosters: (player.boosters ?? {}) as Record<string, { pct: number; expiresAt: string }>,
    equipSlots: { used: equipped.length, max: PERMANENT_EQUIP_SLOTS },
  };
}

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

/**
 * Leaderboard categories, computed live from season stats — v1's seven plus
 * the walkthrough commitments (guide §14/§19): mostWanted (sum of active
 * bounties on your head) and missions (v1 tab parity); bountyHunter ranks
 * bounty CREDITS collected (player payouts + redeemed faction claims), with
 * heads collected as the secondary score.
 */
const LEADERBOARD_CATEGORIES = [
  "overall",
  "combat",
  "trade",
  "explorer",
  "missions",
  // Gap #32: v1's Achiever board — the one category that survived the port
  // only as a season-end award. Scores `goalsCompleted` (claimed goal-ladder
  // tiers), which goals.claimTier now actually writes.
  "achiever",
  "bountyHunter",
  "mostWanted",
  "smuggler",
  "corps",
  // #390/#391 Dominion (additive — no shipped client sends these). Both
  // return the solo board in `players` AND the corp board in `corps`:
  // `dominion` ranks the season total (secondary = the recent window),
  // `dominionRecent` ranks the last-30-days window (secondary = season).
  "dominion",
  "dominionRecent",
] as const;

export const screensRouter = router({
  /** ShipScreen hydrator: player + garage + sector + owned planets. */
  ship: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const shipCatalog = await getShipCatalog(ctx.db, player.galaxyId);
      const { shipCargo } = await import("@bbs/db");
      const [garage, sector, owned] = await Promise.all([
        listShips(ctx.db, player.id),
        getSectorView(ctx.db, player),
        ctx.db
          .select()
          .from(planets)
          .where(and(eq(planets.galaxyId, player.galaxyId), eq(planets.ownerPlayerId, player.id))),
      ]);
      const activeShip = garage.find((s: (typeof garage)[number]) => s.active);
      const cargo = activeShip
        ? await ctx.db.select().from(shipCargo).where(eq(shipCargo.shipId, activeShip.id))
        : [];
      const [marketForVolumes, { contraband }] = await Promise.all([
        getMarketCatalog(ctx.db, player.galaxyId),
        getSmugglingConfig(ctx.db, player.galaxyId),
      ]);
      const volumes: CargoVolumes = commodityVolumes(marketForVolumes, contraband);
      const cargoUsed = cargo.reduce((sum: number, lot: (typeof cargo)[number]) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
      return {
        player: await playerStateFor(ctx.db, player),
        faction: { side: factionSideOf(player.alignment), tier: alignmentTier(player.alignment) },
        // Specialization card (v2.0.7): derived here — the client only formats.
        roleProfile: buildRoleProfile(player, await getRolesConfig(ctx.db, player.galaxyId)),
        // Special Items card (v2.0.7): event inventory joined to the registry.
        eventInventory: buildEventInventory(player),
        ships: garage.map((ship: (typeof garage)[number]) => {
          const shipClass = shipCatalog.classes.find((c) => c.key === ship.classKey);
          const tech = normalizeTech(ship.upgrades);
          return {
            id: ship.id,
            classKey: ship.classKey,
            /** Catalog display name + tier (v2.0.3) — clients never map classKey themselves. */
            className: shipClass?.name ?? ship.classKey,
            tier: shipClass?.tier ?? 1,
            name: ship.name,
            active: ship.active,
            holds: ship.holds,
            shields: ship.shields,
            fighters: ship.fighters,
            torps: ship.torps,
            hull: ship.hull,
            maxStats: shipClass ? maxStatsFor(shipClass, tech) : null,
            /** Signature ability (T3+) — the ship screen's "Special Ability" line. */
            specialAbility: shipClass?.specialAbility ?? null,
          };
        }),
        sector,
        cargo: cargo.map((lot: (typeof cargo)[number]) => ({
          commodity: lot.commodity,
          units: lot.units,
          contraband: lot.contraband,
          // Weighted-average acquisition cost — the client's real pre-trade
          // cost basis (0 = acquired free: loot, withdrawals, deliveries).
          avgCost: lot.avgCost,
        })),
        cargoUsed,
        // THE per-key hold volumes (contracts CargoVolumes) — the same map
        // cargoUsed was summed with. Planet storage / withdraw Max / trade
        // Max on the client all read this; no client carries a volume table.
        cargoVolumes: volumes,
        // Effective capacity — one path (cargo_compressors bonus included).
        cargoCapacity: activeShip
          ? effectiveHoldsOf(shipCatalog.classes.find((c) => c.key === activeShip.classKey), activeShip)
          : 0,
        planets: owned.map((p: (typeof owned)[number]) => ({
          id: p.id,
          name: p.name,
          sectorNumber: p.sectorNumber,
          population: p.population,
          isStarbase: p.isStarbase,
          productionReady: p.productionReady,
        })),
      };
    } catch (err) {
      rethrow(err);
    }
  }),

  /** Port/Starport hydrator: local ports w/ services + live quote sheets. */
  port: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const market = await getMarketCatalog(ctx.db, player.galaxyId);
      // Service pricing the client renders BEFORE buying (v2.0.6): the
      // provisions knobs live on the season's turn_costs config and intel on
      // the repo constant — without this block the client could only guess.
      const turnCosts = await getTurnCosts(ctx.db, player.galaxyId);
      const { provisionRate, provisionMaxPerCycle, cycleLengthHours, provisionPriceGrowth } = turnCosts;
      const { currentBoundary } = getCycleBoundary(new Date(), cycleLengthHours);
      const stats = player.stats as Record<string, unknown>;
      const provisionsBoughtThisCycle =
        stats.lastProvisionCycle === currentBoundary.toISOString() ? Number(stats.provisionsThisCycle ?? 0) : 0;
      const localPorts = await ctx.db
        .select()
        .from(ports)
        .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
      const detailed = await Promise.all(
        localPorts.map(async (port: (typeof localPorts)[number]) => {
          let info: Awaited<ReturnType<typeof getPortInfo>>;
          try {
            info = await getPortInfo(ctx.db, player, port.id, market);
          } catch (err) {
            // Surrender at the registry, screen side (#581): the capital that
            // refuses this captain still opens its REGISTRY when it holds a
            // live warrant on them — the payoff mutation already waives the
            // gate for exactly that (#410), but nothing could reach it while
            // this read refused. No services, no quotes: older clients still
            // render the registry place (keyed off the archetype), and every
            // other service mutation stays gated server-side.
            if (!(err instanceof DockingError) || err.gameCode !== "DOCKING_DENIED") throw err;
            const surrender = await surrenderFactionAt(ctx.db, player, [port]);
            if (surrender === null || surrender !== err.details.faction) throw err;
            return {
              id: port.id,
              name: port.name,
              archetype: port.archetype,
              services: [] as string[],
              taxRate: 0,
              heldBy: port.ownerCorpId,
              quotes: [] as Awaited<ReturnType<typeof getPortInfo>>["commodities"],
              /** #581 (additive): docking refused — registry only, to settle this faction's warrant. */
              registryOnly: { faction: surrender, reason: err.message } as
                | { faction: "federation" | "pirate"; reason: string }
                | undefined,
            };
          }
          return {
            id: port.id,
            name: port.name,
            archetype: port.archetype,
            services: info.port.services,
            taxRate: info.port.taxRate,
            heldBy: port.ownerCorpId,
            quotes: info.commodities,
            registryOnly: undefined as { faction: "federation" | "pirate"; reason: string } | undefined,
          };
        })
      );
      return {
        player: await playerStateFor(ctx.db, player),
        ports: detailed,
        pricing: {
          // #369 escalating provisions: `provisionRate` is what ONE provision
          // costs you right now (the next rung) — exact for a 1-turn buy on
          // Play 2.6.0, whose multi-turn buys the repo trims to fit
          // `turns × provisionRate`. New clients read the schedule below.
          provisionRate: provisionUnitPrice(turnCosts, provisionsBoughtThisCycle),
          provisionMaxPerCycle,
          provisionsBoughtThisCycle,
          provisionBaseRate: provisionRate,
          provisionPriceGrowth,
          /** Price of each remaining turn in this cycle's ration, in order (sum a prefix to quote k turns). */
          provisionPrices: Array.from({ length: Math.max(0, provisionMaxPerCycle - provisionsBoughtThisCycle) }, (_, i) =>
            provisionUnitPrice(turnCosts, provisionsBoughtThisCycle + i)
          ),
          intelCost: INTEL.cost,
          intelSectorsRevealed: INTEL.sectorsRevealed,
        },
      };
    } catch (err) {
      rethrow(err);
    }
  }),

  /** Feed hydrator: recent public events + the player's private channel. */
  feed: playerProcedure
    .input(z.object({ limit: z.number().int().min(1).max(100).default(50) }).optional())
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      // "Your Recent Highlights" (gap #29): the client has always had the
      // section — it read a `recommendations` array the seam hardcoded to
      // [], so the card never rendered once in v2. v1 built it by searching
      // the player's OWN feed for major/critical rows in the last week;
      // that is exactly what this is, off the same severity table the
      // client styles with (FEED_HIGHLIGHT_EVENT_TYPES). Its own read, not
      // a filter over the page: a fight you lost three days ago is the
      // highlight that matters and it is long gone from a 50-row window.
      const highlightSince = new Date(Date.now() - HIGHLIGHT_WINDOW_MS);
      // PINNED posts (gap #23) come from their own read, not from the window:
      // an operator pins a notice precisely so it stays visible, and a pin
      // that fell off the bottom of the 50-row page would be no pin at all.
      // feed_pins holds at most MAX_PINNED_FEED_ITEMS rows per galaxy and
      // cascades with the post, so this is a keyed read of ≤3 rows.
      const [rows, pinned, highlights] = await Promise.all([
        ctx.db
          .select()
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.galaxyId, player.galaxyId),
              or(isNull(outboxEvents.playerId), eq(outboxEvents.playerId, player.id)),
              // The outbox is the ENGINE bus (goal dispatch, mission progression,
              // sinks) — the feed shows only the curated story types. Without
              // this, every PlayerMoved/trade engine event renders as feed noise.
              inArray(outboxEvents.eventType, [...FEED_EVENT_TYPES])
            )
          )
          .orderBy(desc(outboxEvents.id))
          .limit(input?.limit ?? 50),
        ctx.db
          .select({
            id: outboxEvents.id,
            eventType: outboxEvents.eventType,
            playerId: outboxEvents.playerId,
            payload: outboxEvents.payload,
            createdAt: outboxEvents.createdAt,
          })
          .from(feedPins)
          .innerJoin(outboxEvents, eq(outboxEvents.id, feedPins.eventId))
          .where(eq(feedPins.galaxyId, player.galaxyId))
          .orderBy(desc(feedPins.pinnedAt)),
        ctx.db
          .select({
            id: outboxEvents.id,
            eventType: outboxEvents.eventType,
            playerId: outboxEvents.playerId,
            payload: outboxEvents.payload,
            createdAt: outboxEvents.createdAt,
          })
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.galaxyId, player.galaxyId),
              eq(outboxEvents.playerId, player.id),
              gt(outboxEvents.createdAt, highlightSince),
              inArray(outboxEvents.eventType, [...FEED_HIGHLIGHT_EVENT_TYPES])
            )
          )
          .orderBy(desc(outboxEvents.id))
          .limit(MAX_FEED_HIGHLIGHTS),
      ]);
      type Row = { id: number; eventType: string; playerId: string | null; payload: unknown; createdAt: Date };
      // Hidden planet locations (#338): THE read-path gate runs over every
      // row this hydrate serializes, so historic public claims stop leaking.
      const [pinnedRows, windowRows, highlightRows] = await Promise.all([
        redactPlanetLocations(ctx.db, player.id, pinned as Row[]),
        redactPlanetLocations(ctx.db, player.id, rows as Row[]),
        redactPlanetLocations(ctx.db, player.id, highlights as Row[]),
      ]);
      const pinnedIds = new Set(pinnedRows.map((r) => r.id));
      // Pins first, then the window with the pinned rows filtered out so a
      // pinned post inside the page does not render twice.
      const ordered: Array<readonly [Row, boolean]> = [
        ...pinnedRows.map((row) => [row, true] as const),
        ...windowRows.filter((row) => !pinnedIds.has(row.id)).map((row) => [row, false] as const),
      ];
      // Reaction counts ride the hydrate (meta-social §4): two grouped reads
      // for the whole page, so the chip row renders with real numbers on the
      // first paint instead of a second round trip per item. Keyed off
      // `ordered`, not `rows` — a pinned post that has scrolled out of the
      // window still renders, and it needs its counts too.
      const reactions = await reactionsForEvents(ctx.db, {
        eventIds: [...ordered.map(([row]) => row.id), ...highlightRows.map((row) => row.id)],
        viewerPlayerId: player.id,
      });
      const wire = (row: Row, isPinned: boolean) => ({
        id: row.id,
        eventType: row.eventType,
        private: row.playerId !== null,
        pinned: isPinned,
        payload: row.payload,
        at: row.createdAt.toISOString(),
        reactions: reactions.get(row.id)?.reactions ?? {},
        myReactions: reactions.get(row.id)?.myReactions ?? [],
      });
      // Galaxy posts (comms-hub v0.3 §1.1) ride the same hydrate: one
      // timeline on the client, merged by time. Not outbox rows, so their
      // own read; the composer's rules come along so nothing is mirrored.
      const chat = await getSeasonChatConfig(ctx.db, player.galaxyId);
      const posts = await listGalaxyMessages(ctx.db, { galaxyId: player.galaxyId, viewerPlayerId: player.id, limit: input?.limit ?? 50 });
      return {
        events: ordered.map(([row, isPinned]) => wire(row, isPinned)),
        highlights: highlightRows.map((row) => wire(row, false)),
        posts: posts.messages,
        posting: postingRules(chat, player, (await activeSilence(ctx.db, player.id))?.until ?? null),
      };
    }),

  /** Leaderboards: v1's categories computed live from season stats. */
  leaderboard: playerProcedure
    .input(
      z.object({
        category: z.enum(LEADERBOARD_CATEGORIES).default("overall"),
        limit: z.number().int().min(1).max(100).default(25),
      })
    )
    // Explicit wire shape (v2.0.8): the board used to ship whatever the
    // resolver built off an unprojected `select()` on players — including
    // `tiebreak: credits + bankCredits`, a live exact-wealth ranking of the
    // galaxy, and one careless spread away from userId / sectorNumber /
    // cloakedUntil. Ordering stays server-side; only these columns cross.
    .output(LEADERBOARD_OUTPUT)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const active = (await ctx.db
        .select(LEADERBOARD_COLUMNS)
        .from(players)
        .where(and(eq(players.galaxyId, player.galaxyId), isNull(players.leftAt)))) as LeaderRow[];

      const identityConfig = await getIdentityConfig(ctx.db, player.galaxyId);
      const boardIdentity = (p: LeaderRow) => {
        const id = toIdentityWire(p, identityConfig);
        return { rankTitle: id.rankTitle, rankTrack: id.rankTrack, paragon: id.paragon.rank };
      };
      const stat = (p: LeaderRow, key: string) => ((p.stats as Record<string, number>)[key] ?? 0);
      const netWorth = (p: LeaderRow) => p.credits + p.bankCredits;

      // Season scoring rules (pinned per galaxy at creation; the live galaxy
      // reads every flag OFF → the classic overall + corps boards).
      const scoring = await getSeasonScoringConfig(ctx.db, player.galaxyId).catch((err: unknown) => rethrow(err));

      if (input.category === "dominion" || input.category === "dominionRecent") {
        // #390/#391 — the PREVIEW is live on every galaxy. Totals only:
        // nothing about holdings or sectors crosses (hidden planets, #338).
        const recent = input.category === "dominionRecent";
        const boards = await dominionBoards(ctx.db, player.galaxyId, { recentWindowDays: scoring.dominion.recentWindowDays });
        const byId = new Map<string, LeaderRow>(active.map((p: LeaderRow) => [p.id, p]));
        const players_ = boards.players
          .map((b) => ({ b, primary: recent ? b.recent : b.season, other: recent ? b.season : b.recent }))
          .filter((x) => x.primary > 0)
          .sort((a, b) => b.primary - a.primary || b.other - a.other || a.b.handle.localeCompare(b.b.handle))
          .slice(0, input.limit)
          .flatMap((x) => {
            const row = byId.get(x.b.playerId);
            if (!row) return [];
            return [
              {
                playerId: row.id,
                handle: row.handle,
                level: row.level,
                score: x.primary,
                secondaryScore: x.other as number | null,
                isMe: row.id === player.id,
                ...boardIdentity(row),
              },
            ];
          });
        const corps_ = boards.corps
          .map((c) => ({ c, primary: recent ? c.recent : c.season, other: recent ? c.season : c.recent }))
          .filter((x) => x.primary > 0)
          .sort((a, b) => b.primary - a.primary || b.other - a.other || a.c.corpName.localeCompare(b.c.corpName))
          .slice(0, input.limit)
          .map((x) => ({ corpId: x.c.corpId, corpName: x.c.corpName, score: x.primary, members: x.c.members, secondaryScore: x.other }));
        return { category: input.category, players: players_, corps: corps_, scoreKind: "dominion" as const, dominionCounts: scoring.dominionCounts };
      }

      // #386 — THE one season score (xp×10 + credits/1000 + kills×500 +
      // Dominion) ranks the overall + corps boards on a galaxy whose pinned
      // rules say so; Dominion joins it only where it counts.
      const dominionOf = scoring.unifiedScore && scoring.dominionCounts
        ? await dominionTotals(ctx.db, player.galaxyId, { recentWindowDays: scoring.dominion.recentWindowDays })
        : new Map<string, { season: number; recent: number }>();
      const oneScore = (p: LeaderRow): number =>
        seasonScore({ xp: p.xp, netWorth: netWorth(p), kills: stat(p, "kills"), dominion: dominionOf.get(p.id)?.season ?? 0 });

      const score = (p: LeaderRow): number => {
        switch (input.category) {
          case "overall":
            if (scoring.unifiedScore) return oneScore(p);
            return p.xp; // #1055: XP is the season metric (creditsEarned tiebreak below)
          case "combat":
            return stat(p, "kills");
          case "trade":
            return stat(p, "tradesCompleted");
          case "explorer":
            return stat(p, "sectorsExplored");
          case "missions":
            return stat(p, "missionsCompleted");
          case "achiever":
            return stat(p, "goalsCompleted");
          case "bountyHunter":
            // Guide §19: bounty CREDITS collected — player payouts at the
            // win + faction claims at redemption (the write paths keep it).
            return stat(p, "totalBountyCreditsEarned");
          case "smuggler":
            return stat(p, "contrabandSold");
          case "mostWanted":
          case "corps":
          case "dominion":
          case "dominionRecent":
            return 0; // aggregated below / above
        }
      };
      const secondary = (p: LeaderRow): number | null => {
        switch (input.category) {
          case "overall":
            return bucketedCredits(netWorth(p)); // v1: score line shows XP | CR (bucketed)
          case "bountyHunter":
            return stat(p, "bountiesCollected"); // heads collected
          default:
            return null;
        }
      };

      if (input.category === "corps") {
        const byCorp = new Map<string, { score: number; members: number }>();
        for (const p of active) {
          if (!p.corpId) continue;
          const entry = byCorp.get(p.corpId) ?? { score: 0, members: 0 };
          // v1 corp weighting: xp×10 + credits/1000.
          // #386: Σ of the one season score on a pinned galaxy (the Corp
          // Champion already sums the podium score); else the v1 weighting.
          entry.score += scoring.unifiedScore ? oneScore(p) : p.xp * 10 + Math.floor(netWorth(p) / 1000);
          entry.members += 1;
          byCorp.set(p.corpId, entry);
        }
        const corpRows = byCorp.size
          ? await ctx.db.select({ id: corps.id, name: corps.name }).from(corps).where(eq(corps.galaxyId, player.galaxyId))
          : [];
        const nameOf = new Map<string, string>(corpRows.map((c: { id: string; name: string }) => [c.id, c.name]));
        const rows = [...byCorp.entries()]
          .map(([corpId, v]) => ({ corpId, corpName: nameOf.get(corpId) ?? "Unknown Corp", ...v }))
          .sort((a, b) => b.score - a.score)
          .slice(0, input.limit);
        return { category: input.category, corps: rows, players: [] };
      }

      if (input.category === "mostWanted") {
        // Guide §14: sum of ACTIVE bounties on each head (player + faction
        // sources), bounty count as the secondary score. Heads only — a
        // clean record keeps you off this board entirely.
        // Faction warrants count at their COOLED value (#415): heat decays
        // between offences, so the face amount on the row overstates it.
        let bountyConfig: Awaited<ReturnType<typeof getBountyConfig>> | null = null;
        try {
          bountyConfig = await getBountyConfig(ctx.db, player.galaxyId);
        } catch {
          bountyConfig = null;
        }
        const boardNow = new Date();
        const liveRows = await ctx.db
          .select({
            targetPlayerId: bounties.targetPlayerId,
            source: bounties.source,
            amount: bounties.amount,
            stats: players.stats,
          })
          .from(bounties)
          .innerJoin(players, eq(players.id, bounties.targetPlayerId))
          .where(and(eq(bounties.galaxyId, player.galaxyId), eq(bounties.status, "active")));
        const heatBy = new Map<string, { targetPlayerId: string; total: number; count: number }>();
        for (const row of liveRows) {
          const amount = bountyConfig ? warrantAmountNow(bountyConfig, row, row.stats, boardNow) : row.amount;
          if (amount <= 0) continue;
          const h = heatBy.get(row.targetPlayerId) ?? { targetPlayerId: row.targetPlayerId, total: 0, count: 0 };
          h.total += amount;
          h.count += 1;
          heatBy.set(row.targetPlayerId, h);
        }
        const heat = [...heatBy.values()];
        const byId = new Map<string, LeaderRow>(active.map((p: LeaderRow) => [p.id, p]));
        const rows = heat
          .flatMap((h: { targetPlayerId: string; total: number; count: number }) => {
            const target = byId.get(h.targetPlayerId);
            if (!target) return [];
            return [
              {
                playerId: target.id,
                handle: target.handle,
                level: target.level,
                score: h.total,
                secondaryScore: h.count as number | null,
                isMe: target.id === player.id,
                ...boardIdentity(target),
              },
            ];
          })
          .sort(
            (a: { score: number; secondaryScore: number | null }, b: { score: number; secondaryScore: number | null }) =>
              b.score - a.score || (b.secondaryScore ?? 0) - (a.secondaryScore ?? 0)
          )
          .slice(0, input.limit);
        return { category: input.category, players: rows, corps: [] };
      }

      // Net worth breaks ties SERVER-SIDE and never crosses the wire.
      const rows = active
        .map((p: LeaderRow) => ({
          playerId: p.id,
          handle: p.handle,
          level: p.level,
          score: score(p),
          secondaryScore: secondary(p),
          tiebreak: netWorth(p),
          isMe: p.id === player.id,
          identity: boardIdentity(p),
        }))
        .sort((a, b) => b.score - a.score || b.tiebreak - a.tiebreak)
        .slice(0, input.limit)
        .map((row) => ({
          playerId: row.playerId,
          handle: row.handle,
          level: row.level,
          score: row.score,
          secondaryScore: row.secondaryScore,
          isMe: row.isMe,
          ...row.identity,
        }));
      return {
        category: input.category,
        players: rows,
        corps: [],
        ...(input.category === "overall" ? { scoreKind: scoring.unifiedScore ? ("seasonScore" as const) : ("xp" as const) } : {}),
      };
    }),
});
