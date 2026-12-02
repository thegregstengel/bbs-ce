/**
 * Player repository — per-season enrollment over @bbs/db.
 * Port of v1 `seasonJoin` (enhancedSeasonManagerV2.joinEnhancedSeason) +
 * `resetPlayerSeasonState(mode:'join')`: seed values come from the schema
 * defaults (credits 5000, sector 0 — one copy, in the DB) except the turn
 * tank, which fills from `turn_costs.maxTurns` (leg 4), plus the
 * starter loadout from @bbs/domain. All join rules run inside one
 * transaction; the partial unique indexes are the last word under races.
 */
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  bounties,
  bountyClaims,
  deployables,
  limpets,
  mercContracts,
  navBeacons,
  npcTradeLedger,
  pendingCombat,
  playerEventProgress,
  playerGoals,
  playerInsignia,
  playerItems,
  players,
  shipCargo,
  ships,
  seasons,
  outboxEvents,
  sectorVisits,
  type Db,
} from "@bbs/db";
import { STARTER_SHIP, handleSearchPattern, normalizeHandle, startingTurnTank } from "@bbs/domain";
import { SeasonError, detachPlayerSocial, forfeitBondsOnReset, mintPermanentInsignia, recordCreditFlow, releasePlayerPlanets } from "@bbs/jobs";
import { getTurnCosts } from "./config.js";
import { turnStateFor } from "./turns.js";
import { applyFedTowOnRegen } from "./fedTow.js";

export type PlayerRow = typeof players.$inferSelect;
export type ShipRow = typeof ships.$inferSelect;

/** Join-rule violations, mapped to transport codes by the router. */
export class JoinError extends Error {
  constructor(
    public readonly code:
      | "SEASON_NOT_FOUND"
      | "NOT_JOINABLE"
      | "SEASON_FULL"
      | "ALREADY_ACTIVE"
      | "ALREADY_PARTICIPATED"
      | "HANDLE_TAKEN",
    message: string
  ) {
    super(message);
  }
}

export async function getActiveEnrollment(
  db: Db,
  userId: string
): Promise<{ player: PlayerRow; ship: ShipRow | null } | null> {
  const [player] = await db
    .select()
    .from(players)
    .where(and(eq(players.userId, userId), isNull(players.leftAt)))
    .limit(1);
  if (!player) return null;
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  return { player, ship: ship ?? null };
}

/**
 * THE captain-handle search (gap #33). Every search surface funnels here so
 * the matching rule cannot drift again: `player.search` and
 * `utilities.search` used to carry two hand-rolled `ilike` prefixes that
 * disagreed on min length, self-exclusion and result shape.
 *
 * Ordering is `lower(handle)` so a substring hit list is stable and
 * alphabetical rather than physical-row order.
 *
 * PERFORMANCE. A leading-wildcard ILIKE cannot use a btree, so this is a
 * scan of the matched partition:
 *  - galaxy-scoped calls (`galaxyId` set) narrow on `players_handle_active`
 *    (galaxy_id, lower(handle)) first, so the scan covers one season's
 *    roster — hundreds of rows;
 *  - the cross-galaxy admin call scans `players` whole, which grows with
 *    every season forever. Migration 0052 adds a `gin (handle gin_trgm_ops)`
 *    index for exactly that case; it is best-effort (see the migration), and
 *    when pg_trgm is unavailable this degrades to the seq scan it is today.
 * Both search procedures are already in EXPENSIVE_PROCEDURES (60/min).
 */
export async function searchPlayerHandles(
  db: Db,
  opts: {
    query: string;
    limit: number;
    /** Scope to one season's roster. Omit for the cross-galaxy admin lookup. */
    galaxyId?: string;
    /** Drop the caller from their own results. */
    excludePlayerId?: string;
    /** Default true: departed captains stay out of in-game pickers. */
    activeOnly?: boolean;
  }
): Promise<Array<{ id: string; handle: string; level: number }>> {
  const pattern = handleSearchPattern(opts.query);
  if (!pattern) return [];
  const filters = [sql`${players.handle} ilike ${pattern}`];
  if (opts.galaxyId) filters.push(eq(players.galaxyId, opts.galaxyId));
  if (opts.activeOnly !== false) filters.push(isNull(players.leftAt));
  if (opts.excludePlayerId) filters.push(sql`${players.id} <> ${opts.excludePlayerId}`);
  return db
    .select({ id: players.id, handle: players.handle, level: players.level })
    .from(players)
    .where(and(...filters))
    .orderBy(sql`lower(${players.handle}) asc`)
    .limit(opts.limit);
}

/**
 * Lazy turn regeneration at the season's UTC cycle boundaries — a full reset
 * ("reset", v1 A7) or a banked grant per elapsed boundary ("accrue", #337),
 * per the galaxy's turn_costs. The guarded WHERE keeps a concurrent spend
 * from being clobbered by a stale regen; a re-read in the same cycle is a
 * no-op (lastTurnReset is now inside it).
 */
export async function resetTurnsIfDue(db: Db, player: PlayerRow, now = new Date()): Promise<PlayerRow> {
  const { state } = await turnStateFor(db, player, now);
  if (!state.shouldReset) return player;
  const updated = await db.transaction(async (tx) => {
    // #601: Paragon Fed tow rides the same materialize as the tank refill.
    const tow = await applyFedTowOnRegen(tx, player, now);
    const [row] = await tx
      .update(players)
      .set({ turns: state.remaining, lastTurnReset: state.lastReset, ...tow.fields })
      .where(and(eq(players.id, player.id), eq(players.lastTurnReset, player.lastTurnReset)))
      .returning();
    // PRIVATE away-summary receipt (#368): the turns this regen actually
    // credited. This is the path a returning captain's first read takes, so
    // the summary would otherwise find the grant already folded into the row.
    if (row && state.remaining > player.turns) {
      await tx.insert(outboxEvents).values({
        galaxyId: player.galaxyId,
        playerId: player.id,
        eventType: "TurnsBanked",
        payload: { turns: state.remaining - player.turns, grants: state.grants },
      });
    }
    return row;
  });
  if (updated) return updated;
  // Someone else reset first — re-read rather than guess.
  const [fresh] = await db.select().from(players).where(eq(players.id, player.id)).limit(1);
  return fresh ?? player;
}

export async function joinSeason(
  db: Db,
  input: { userId: string; seasonId: string; handle: string }
): Promise<{ player: PlayerRow; ship: ShipRow }> {
  const { userId, seasonId, handle } = input;
  return db.transaction(async (tx) => {
    const [season] = await tx.select().from(seasons).where(eq(seasons.id, seasonId)).limit(1);
    if (!season) throw new JoinError("SEASON_NOT_FOUND", "Season not found");
    if (season.status !== "active" || !season.galaxyId) {
      throw new JoinError("NOT_JOINABLE", "Season is not open for joining");
    }
    const galaxyId = season.galaxyId;

    const [enrolled] = await tx
      .select({ n: count() })
      .from(players)
      .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)));
    if ((enrolled?.n ?? 0) >= season.maxPlayers) throw new JoinError("SEASON_FULL", "Season is full");

    const [active] = await tx
      .select({ id: players.id })
      .from(players)
      .where(and(eq(players.userId, userId), isNull(players.leftAt)))
      .limit(1);
    if (active) throw new JoinError("ALREADY_ACTIVE", "You must leave your current season before joining a new one");

    const [prior] = await tx
      .select({ id: players.id })
      .from(players)
      .where(and(eq(players.userId, userId), eq(players.galaxyId, galaxyId)))
      .limit(1);
    if (prior) throw new JoinError("ALREADY_PARTICIPATED", "You have already participated in this season");

    const [clash] = await tx
      .select({ id: players.id })
      .from(players)
      .where(
        and(eq(players.galaxyId, galaxyId), isNull(players.leftAt), sql`lower(${players.handle}) = ${normalizeHandle(handle)}`)
      )
      .limit(1);
    if (clash) throw new JoinError("HANDLE_TAKEN", "That name is already taken in this galaxy");

    // Credits/sector seeding = schema defaults; ship loadout = domain constant;
    // the turn tank seeds from turn_costs (leg 4 — seasons set the cap; #337 —
    // an accrue-mode season starts captains on one grant, not a full bank).
    const tank = startingTurnTank(await getTurnCosts(tx as never, galaxyId));
    const [player] = await tx.insert(players).values({ userId, galaxyId, handle, ...tank }).returning();
    await recordCreditFlow(tx, { galaxyId, category: "starter_grant", amount: player!.credits + player!.bankCredits });
    const [ship] = await tx
      .insert(ships)
      .values({ playerId: player!.id, ...STARTER_SHIP, active: true, purchasePrice: 0 })
      .returning();

    // The starting sector counts as VISITED (playtest 2026-08-03: a captain
    // who never walked back to sector 0 could never warp there — warp only
    // accepts visited sectors, and nothing recorded the spawn).
    await tx
      .insert(sectorVisits)
      .values({ playerId: player!.id, sectorNumber: player!.sectorNumber })
      .onConflictDoNothing();

    // Founder tier: permanent insignia on the user's honor roll re-mint
    // into every season they join — the ONE cross-season insignia path.
    await mintPermanentInsignia(tx, { userId, playerId: player!.id, galaxyId });

    // PUBLIC galaxy story (feed.ts): playerId null = everyone's feed.
    await tx.insert(outboxEvents).values({
      galaxyId,
      playerId: null,
      eventType: "PlayerJoined",
      payload: { seasonId, handle },
    });

    return { player: player!, ship: ship! };
  });
}

/** What a reset destroyed — the operator's receipt (and the audit `before`). */
export interface ResetSummary {
  ships: number;
  cargoLots: number;
  planets: number;
  tradingPosts: number;
  sectorVisits: number;
  goals: number;
  eventProgress: number;
  items: number;
  insignia: number;
  deployables: number;
  limpets: number;
  beacons: number;
  bountiesExpired: number;
  bountyClaims: number;
}

/**
 * Re-seed a player's SEASON state to a fresh join, in place — the console's
 * remedy for a corrupted or exploit-tainted captain, and the humane way to
 * lift a ban whose ill-gotten spoils should not survive it (v1
 * `adminResetPlayer`, port).
 *
 * Keeps: the account, the enrollment (same galaxy, same handle, same
 * joinedAt) and — deliberately — `users.lifetime_stats`. The season counters
 * being wiped are NOT rolled up first: they are the tainted numbers, and a
 * rollup here would also double-count them at the next real leave/season
 * end. A reset is an erasure, not a departure.
 *
 * Wipes: hulls + cargo, planet holdings (released to the galaxy, trading
 * posts torn down), deployed ordnance, limpets, beacons, goal/event/item/
 * insignia progress, the explored-sector ledger, retinue + trader ledgers,
 * corp and fleet membership, and the credits/xp/level/alignment/turn state.
 * Bounties in both directions expire (history preserved, v1 doctrine);
 * unredeemed faction claims are void.
 *
 * `force` carries season-end semantics for a corp leader (the corp
 * dissolves); without it a leader with members raises LEADER_MUST_TRANSFER,
 * exactly like a player-initiated leave.
 */
export async function resetPlayerSeasonState(
  db: Db,
  input: { playerId: string; force?: boolean }
): Promise<{ player: PlayerRow; ship: ShipRow; summary: ResetSummary }> {
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new SeasonError("NOT_IN_GALAXY", "Not in an active season");
    const { id: playerId, galaxyId } = player;

    // Corp/fleet first: the same rules a leave runs (and the same refusal).
    await detachPlayerSocial(tx, player, { force: input.force ?? false });

    const hulls = await tx.select({ id: ships.id }).from(ships).where(eq(ships.playerId, playerId));
    const shipIds = hulls.map((s: (typeof hulls)[number]) => s.id);
    const [cargoLots] = shipIds.length
      ? await tx.select({ n: sql<number>`count(*)::int` }).from(shipCargo).where(inArray(shipCargo.shipId, shipIds))
      : [{ n: 0 }];

    // THE shared planet release (@bbs/jobs) — the same one a mid-season leave runs.
    const released = await releasePlayerPlanets(tx, playerId);
    const planetIds = released.planetIds;
    const postsRazed = released.postsRazed;

    const deleted = {
      ships: shipIds.length ? (await tx.delete(ships).where(eq(ships.playerId, playerId)).returning({ id: ships.id })).length : 0,
      visits: (await tx.delete(sectorVisits).where(eq(sectorVisits.playerId, playerId)).returning({ n: sectorVisits.sectorNumber })).length,
      goals: (await tx.delete(playerGoals).where(eq(playerGoals.playerId, playerId)).returning({ id: playerGoals.goalId })).length,
      events: (await tx.delete(playerEventProgress).where(eq(playerEventProgress.playerId, playerId)).returning({ id: playerEventProgress.eventId })).length,
      items: (await tx.delete(playerItems).where(eq(playerItems.playerId, playerId)).returning({ id: playerItems.itemId })).length,
      insignia: (await tx.delete(playerInsignia).where(eq(playerInsignia.playerId, playerId)).returning({ id: playerInsignia.id })).length,
      deployables: (await tx.delete(deployables).where(eq(deployables.ownerPlayerId, playerId)).returning({ id: deployables.id })).length,
      limpets: (await tx.delete(limpets).where(eq(limpets.ownerPlayerId, playerId)).returning({ id: limpets.id })).length,
      beacons: (await tx.delete(navBeacons).where(eq(navBeacons.playerId, playerId)).returning({ id: navBeacons.id })).length,
      claims: (
        await tx.delete(bountyClaims).where(and(eq(bountyClaims.hunterPlayerId, playerId), isNull(bountyClaims.redeemedAt))).returning({ id: bountyClaims.id })
      ).length,
    };
    await tx.delete(mercContracts).where(eq(mercContracts.playerId, playerId));
    // #382: active bonds are part of the wiped balance (burned under admin_reset below).
    const bondPrincipal = await forfeitBondsOnReset(tx as never, playerId);
    await tx.delete(npcTradeLedger).where(eq(npcTradeLedger.playerId, playerId));
    await tx.delete(pendingCombat).where(eq(pendingCombat.playerId, playerId));

    // Bounties EXPIRE rather than vanish (v1: preserve the history).
    const expired = await tx
      .update(bounties)
      .set({ status: "expired", resolvedAt: new Date() })
      .where(
        and(
          eq(bounties.status, "active"),
          sql`(${bounties.targetPlayerId} = ${playerId} or ${bounties.postedByPlayerId} = ${playerId})`
        )
      )
      .returning({ id: bounties.id });

    // The seed values are the schema defaults (one copy, in the DB); only the
    // turn tank is config — same rule joinSeason follows.
    const tank = startingTurnTank(await getTurnCosts(tx as never, galaxyId));
    const [reseeded] = await tx
      .update(players)
      .set({
        credits: sql`default`,
        bankCredits: sql`default`,
        xp: sql`default`,
        level: sql`default`,
        sectorNumber: sql`default`,
        alignment: sql`default`,
        ...tank,
        lastTurnReset: new Date(),
        equippedEventItems: [],
        boosters: {},
        cosmetics: {},
        standing: {},
        inventory: {},
        cloakedUntil: null,
        stats: {},
        corpId: null,
        pvpImmuneUntil: null,
        podChoice: null,
      })
      .where(eq(players.id, playerId))
      .returning();
    // Ledger (#332): the reset burns the old balance and re-grants the seed.
    await recordCreditFlow(tx, { galaxyId, category: "admin_reset", amount: player.credits + player.bankCredits + bondPrincipal });
    await recordCreditFlow(tx, { galaxyId, category: "starter_grant", amount: reseeded!.credits + reseeded!.bankCredits });

    const [ship] = await tx
      .insert(ships)
      .values({ playerId, ...STARTER_SHIP, active: true, purchasePrice: 0 })
      .returning();
    await tx
      .insert(sectorVisits)
      .values({ playerId, sectorNumber: reseeded!.sectorNumber })
      .onConflictDoNothing();

    // A reset is "a fresh join" — and fresh joins mint the founder tier.
    // The honor roll is not season progress, so the wipe cannot erase it.
    await mintPermanentInsignia(tx, { userId: player.userId, playerId, galaxyId });

    return {
      player: reseeded!,
      ship: ship!,
      summary: {
        ships: deleted.ships,
        cargoLots: cargoLots?.n ?? 0,
        planets: planetIds.length,
        tradingPosts: postsRazed,
        sectorVisits: deleted.visits,
        goals: deleted.goals,
        eventProgress: deleted.events,
        items: deleted.items,
        insignia: deleted.insignia,
        deployables: deleted.deployables,
        limpets: deleted.limpets,
        beacons: deleted.beacons,
        bountiesExpired: expired.length,
        bountyClaims: deleted.claims,
      },
    };
  });
}
