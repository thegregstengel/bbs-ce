/**
 * Limpet tracker repository (design signed 2026-07-14). Plant (consumes a
 * Limpet Tracker from inventory — bought at starport Supply, v1 model
 * restored 2026-07-15; mines placement rules, 0 turns), latch (entry hook —
 * runs with the other entry triggers AFTER mines), track (carrier moves
 * update the last-known sector), list, self-destruct, and the paid shipyard
 * sweep.
 *
 * Latch semantics: SILENT for the target (no event, no feed); the owner
 * gets a private outbox event. Cloaked ships can't be latched (no
 * presence); PvP-immune players can't be latched; corp-mates CAN (v1:
 * deployables don't spare corp). Planted limpets never appear on scans.
 */
import { and, eq, gt, inArray, isNull, or, sql as dsql } from "drizzle-orm";
import { limpets, outboxEvents, players, ports, ships, type Db } from "@bbs/db";
import {
  LIMPET_ITEM_KEY,
  canLatchLimpet,
  limpetCapReached,
  limpetLatchExpiry,
  pickLimpetLatches,
  type LimpetConfig,
  type OrdnanceCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { assertDeployable } from "./ordnance.js";
import { aggressorImmunityViolation } from "./pvpGates.js";
import { autoLaunch, breakCloak, inventoryOf } from "./items.js";
import { getShipCatalog } from "./config.js";
import { recordCreditFlow } from "@bbs/jobs";

export class LimpetError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "LIMPET_CAP"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_INVENTORY"
      | "NO_SUCH_LIMPET"
      | "NO_SHIPYARD"
      | "NO_ACTIVE_SHIP"
      | "IMMUNE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new LimpetError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

/** Live rows for the cap: planted + attached-and-not-expired. */
function liveLimpetFilter(now: Date) {
  return or(isNull(limpets.expiresAt), gt(limpets.expiresAt, now));
}

/**
 * Plant a limpet in the current sector. Mines placement rules (no-deploy
 * regions/rings/protected ports via assertDeployable), consumes ONE Limpet
 * Tracker from inventory (bought at starport Supply — v1 buy-then-carry,
 * 2026-07-15 ruling), breaks the ship cloak, costs 0 turns. Cap:
 * config.maxPerPlayer live limpets per galaxy.
 */
export async function plantLimpet(
  db: Db,
  input: { playerId: string; config: LimpetConfig; catalog: OrdnanceCatalog; now?: Date }
): Promise<{ player: PlayerRow; limpetId: string; sectorNumber: number; remaining: number; createdAt: Date }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    // Aggressor immunity (pvpGates): a tracker planted under immunity tags
    // captains who cannot answer the planter — same asymmetry as mines.
    {
      const immune = aggressorImmunityViolation(player, now);
      if (immune) throw new LimpetError("IMMUNE", immune.message);
    }
    await assertDeployable(tx, player, input.catalog);

    const [live] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(limpets)
      .where(and(eq(limpets.galaxyId, player.galaxyId), eq(limpets.ownerPlayerId, player.id), liveLimpetFilter(now)));
    if (limpetCapReached(live?.n ?? 0, input.config)) {
      throw new LimpetError("LIMPET_CAP", `You can field at most ${input.config.maxPerPlayer} limpet trackers`);
    }

    // v1 buy-then-carry: one tracker consumed per plant; nothing charged here.
    const inventory = inventoryOf(player);
    const aboard = inventory[LIMPET_ITEM_KEY] ?? 0;
    if (aboard < 1) {
      throw new LimpetError("INSUFFICIENT_INVENTORY", "No Limpet Tracker aboard — buy one at a starport's Supply shop");
    }
    inventory[LIMPET_ITEM_KEY] = aboard - 1;

    await breakCloak(tx, player.id); // deploying drops the cloak (v1 #815)
    await autoLaunch(tx, player.id); // ...and the landing shield (#407)
    const [row] = await tx
      .insert(limpets)
      .values({ galaxyId: player.galaxyId, ownerPlayerId: player.id, state: "planted", plantedSector: player.sectorNumber, createdAt: now })
      .returning();
    const [updated] = await tx
      .update(players)
      .set({ inventory })
      .where(eq(players.id, player.id))
      .returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "LimpetPlanted",
      payload: { limpetId: row!.id, sectorNumber: player.sectorNumber },
    });
    return { player: updated!, limpetId: row!.id, sectorNumber: player.sectorNumber, remaining: aboard - 1, createdAt: now };
  });
}

export interface LimpetLatchInput {
  player: PlayerRow;
  /** Cloak state at DEPARTURE (moving breaks the cloak in-tx before arrival). */
  wasCloaked: boolean;
  config: LimpetConfig;
  now: Date;
}

/**
 * Entry hook — call INSIDE movePlayer/warpTo/wormholeTransit after the
 * location write, AFTER mines (surviving the minefield then getting tagged
 * is the intended drama). Planted limpets in the sector owned by someone
 * else latch onto the arriving ship — at most ONE per planter per hull
 * (#608). Silent for the target; each latching owner gets a private
 * outbox event. Extra planted rows from the same planter stay planted.
 */
export async function applyLimpetLatch(tx: Tx, input: LimpetLatchInput): Promise<void> {
  const { player, config, now } = input;
  if (player.pvpImmuneUntil && player.pvpImmuneUntil > now) return;
  if (input.wasCloaked) return;

  const waiting = await tx
    .select()
    .from(limpets)
    .where(
      and(eq(limpets.galaxyId, player.galaxyId), eq(limpets.state, "planted"), eq(limpets.plantedSector, player.sectorNumber))
    )
    .for("update");
  const eligible = waiting.filter((l) =>
    canLatchLimpet({ isOwner: l.ownerPlayerId === player.id, shipCloaked: input.wasCloaked, pvpImmune: false })
  );
  if (eligible.length === 0) return;

  const [ship] = await tx
    .select({ id: ships.id, classKey: ships.classKey })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  if (!ship) return;

  // #608: skip planters who already ride this hull, and collapse multi-plant
  // waves to one latch each (oldest wins; extras stay planted).
  const ownerIds = [...new Set(eligible.map((l) => l.ownerPlayerId))];
  const alreadyOnHull = await tx
    .select({ ownerPlayerId: limpets.ownerPlayerId })
    .from(limpets)
    .where(
      and(
        eq(limpets.targetShipId, ship.id),
        eq(limpets.state, "attached"),
        inArray(limpets.ownerPlayerId, ownerIds),
        or(isNull(limpets.expiresAt), gt(limpets.expiresAt, now))
      )
    );
  const toLatch = pickLimpetLatches(eligible, new Set(alreadyOnHull.map((r) => r.ownerPlayerId)));
  if (toLatch.length === 0) return;

  // The Warrant (epic hull, warrant_tracking): a limpet latching while its
  // PLANTER's active ship is The Warrant never expires (expiresAt null —
  // decided at latch time; later hull switches don't retro-expire it).
  const catalog = await getShipCatalog(tx as never, player.galaxyId);
  const latchOwnerIds = [...new Set(toLatch.map((l) => l.ownerPlayerId))];
  const ownerShips = await tx
    .select({ playerId: ships.playerId, classKey: ships.classKey })
    .from(ships)
    .where(and(inArray(ships.playerId, latchOwnerIds), eq(ships.active, true)));
  const ownerClassOf = new Map(ownerShips.map((s) => [s.playerId, catalog.classes.find((c) => c.key === s.classKey)]));
  for (const l of toLatch) {
    await tx
      .update(limpets)
      .set({
        state: "attached",
        targetPlayerId: player.id,
        targetShipId: ship.id,
        attachedAt: now,
        lastKnownSector: player.sectorNumber,
        expiresAt: limpetLatchExpiry(ownerClassOf.get(l.ownerPlayerId), now, config),
      })
      .where(eq(limpets.id, l.id));
  }
  // One private ping per OWNER (no event for the target — silent latch).
  await tx.insert(outboxEvents).values(
    toLatch.map((l) => ({
      galaxyId: player.galaxyId,
      playerId: l.ownerPlayerId,
      eventType: "LimpetAttached",
      payload: { limpetId: l.id, sectorNumber: player.sectorNumber, targetHandle: player.handle, targetShipClass: ship.classKey },
    }))
  );
}

/**
 * Carrier tracking — call INSIDE movePlayer/warpTo/wormholeTransit after
 * the location write (before the latch pass, so a fresh latch's own sector
 * write wins). An attached limpet keeps reporting even if the carrier later
 * cloaks: cloak fools sensors, not a device on the hull.
 *
 * HULL-KEYED (#495) — the same key the latch writes and the shipyard sweep
 * deletes by. It used to follow `targetPlayerId`, so after a ship switch the
 * device trailed the PLAYER into a hull it was never on, and the sweep (which
 * scrubs the active hull) could not find it. Now a limpet on a parked hull
 * stays reporting the hangar sector, and switching back to that hull lets the
 * sweep remove it. `targetPlayerId` is refreshed to whoever is flying the hull
 * so the owner's list names the real carrier.
 */
export async function trackLimpetCarrier(tx: Tx, input: { playerId: string; sectorNumber: number; now: Date }): Promise<void> {
  const [ship] = await tx
    .select({ id: ships.id })
    .from(ships)
    .where(and(eq(ships.playerId, input.playerId), eq(ships.active, true)))
    .limit(1);
  if (!ship) return;
  await tx
    .update(limpets)
    .set({ lastKnownSector: input.sectorNumber, targetPlayerId: input.playerId })
    .where(
      and(
        eq(limpets.targetShipId, ship.id),
        eq(limpets.state, "attached"),
        // Null expiry = a Warrant-planted eternal tracker — always reporting.
        or(isNull(limpets.expiresAt), gt(limpets.expiresAt, input.now))
      )
    );
}

export interface LimpetListRow {
  id: string;
  state: "planted" | "attached";
  sectorNumber: number;
  createdAt: Date;
  targetHandle: string | null;
  targetShipClass: string | null;
  lastKnownSector: number | null;
  attachedAt: Date | null;
  expiresAt: Date | null;
}

/** The owner's live limpets (expired attached rows are dead — hidden). */
export async function listLimpets(db: Db, player: PlayerRow, now = new Date()): Promise<LimpetListRow[]> {
  const targetPlayers = players;
  const rows = await db
    .select({
      id: limpets.id,
      state: limpets.state,
      plantedSector: limpets.plantedSector,
      createdAt: limpets.createdAt,
      targetHandle: targetPlayers.handle,
      targetShipClass: ships.classKey,
      lastKnownSector: limpets.lastKnownSector,
      attachedAt: limpets.attachedAt,
      expiresAt: limpets.expiresAt,
    })
    .from(limpets)
    .leftJoin(targetPlayers, eq(targetPlayers.id, limpets.targetPlayerId))
    .leftJoin(ships, eq(ships.id, limpets.targetShipId))
    .where(and(eq(limpets.galaxyId, player.galaxyId), eq(limpets.ownerPlayerId, player.id), liveLimpetFilter(now)));
  return rows.map((r) => ({
    id: r.id,
    state: r.state as "planted" | "attached",
    sectorNumber: r.plantedSector,
    createdAt: r.createdAt,
    targetHandle: r.targetHandle,
    targetShipClass: r.targetShipClass,
    lastKnownSector: r.lastKnownSector,
    attachedAt: r.attachedAt,
    expiresAt: r.expiresAt,
  }));
}

/** Self-destruct: owner removes one of their limpets — destroyed, not refunded. */
export async function destroyLimpet(db: Db, input: { playerId: string; limpetId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const deleted = await tx
      .delete(limpets)
      .where(and(eq(limpets.id, input.limpetId), eq(limpets.ownerPlayerId, player.id)))
      .returning({ id: limpets.id });
    if (deleted.length === 0) throw new LimpetError("NO_SUCH_LIMPET", "No such limpet tracker of yours");
  });
}

/**
 * Shipyard sweep — flat config fee charged EVEN IF CLEAN (v1 semantics).
 * Removes ALL limpets attached to the caller's active ship (every planter,
 * every row — never "one of N") and reveals each planter's handle + the
 * sector where it was planted. Wallet-only funding (banking is a pure safe
 * — no service auto-draws). Expired stragglers are scrubbed silently,
 * revealing nothing (they were already dead).
 */
export async function sweepLimpets(
  db: Db,
  input: { playerId: string; config: LimpetConfig; shipyardArchetypes: string[]; now?: Date }
): Promise<{ player: PlayerRow; cost: number; swept: Array<{ planterHandle: string; plantedSector: number }> }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const portRows = await tx
      .select({ archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    if (!portRows.some((p) => input.shipyardArchetypes.includes(p.archetype))) {
      throw new LimpetError("NO_SHIPYARD", "No shipyard services in this sector");
    }
    const [ship] = await tx
      .select({ id: ships.id })
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    if (!ship) throw new LimpetError("NO_ACTIVE_SHIP", "No active ship to sweep");

    // Flat fee, clean hull or not. Wallet-only.
    const cost = input.config.sweepCost;
    if (player.credits < cost) {
      throw new LimpetError("INSUFFICIENT_CREDITS", `A detection sweep costs ${cost} credits`);
    }

    // Scrub-all on this hull (#608): every attached row for targetShipId —
    // never LIMIT 1 / "first planter only".
    const removed = await tx
      .delete(limpets)
      .where(and(eq(limpets.targetShipId, ship.id), eq(limpets.state, "attached")))
      .returning({ ownerPlayerId: limpets.ownerPlayerId, plantedSector: limpets.plantedSector, expiresAt: limpets.expiresAt });
    const live = removed.filter((r) => !r.expiresAt || r.expiresAt > now);
    const planterIds = [...new Set(live.map((r) => r.ownerPlayerId))];
    const planters = planterIds.length
      ? await tx.select({ id: players.id, handle: players.handle }).from(players).where(inArray(players.id, planterIds))
      : [];
    const handleOf = new Map(planters.map((p) => [p.id, p.handle]));
    const swept = live.map((r) => ({
      planterHandle: handleOf.get(r.ownerPlayerId) ?? "unknown",
      plantedSector: r.plantedSector,
    }));

    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "limpet_sweep", amount: cost, now });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "LimpetsSwept",
      payload: { cost, removed: swept.length, swept },
    });
    // THE PLANTERS' NOTICE — private, one per planter (never one per limpet).
    //
    // The sweep hands the SWEEPER every planter's handle and planting sector,
    // and told the planters nothing at all: a stakeout they paid for simply
    // stopped reporting, with no way to tell "swept" from "still running,
    // target parked". Symmetry with the sweeper's own summary, and the same
    // id-plus-denormalized-handle rule the mine-trigger fix set — handles are
    // renameable, so the id is what survives a rename.
    const byPlanter = new Map<string, number>();
    for (const row of live) byPlanter.set(row.ownerPlayerId, (byPlanter.get(row.ownerPlayerId) ?? 0) + 1);
    if (byPlanter.size > 0) {
      await tx.insert(outboxEvents).values(
        [...byPlanter.entries()].map(([planterId, count]) => ({
          galaxyId: player.galaxyId,
          playerId: planterId, // PRIVATE to the planter
          eventType: "LimpetSwept",
          payload: {
            count,
            sweeperPlayerId: player.id,
            sweeperHandle: player.handle,
            /** Where the sweep happened — the shipyard, not the planting sector. */
            sectorNumber: player.sectorNumber,
          },
        }))
      );
    }
    return { player: updated!, cost, swept };
  });
}
