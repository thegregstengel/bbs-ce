/**
 * NPC diplomacy — interactions on a PENDING encounter (v1 interactV1).
 * Every path consumes the pending contact one way or another: pirates
 * bribed or fought, traders traded with or robbed, patrols submitted to.
 */
import { and, eq } from "drizzle-orm";
import { npcs, pendingCombat, players, shipCargo, ships, type Db } from "@bbs/db";
import {
  applyAlignmentDeed,
  bribeCostForTier,
  bribeSuccessChance,
  commodityVolumes,
  contrabandOnlyTake,
  effectiveHoldsOf,
  encounterOutsOf,
  proportionalCargoTake,
  robPurseForTier,
  surrenderTake,
  type DiplomacyConfig,
  type MarketCatalog,
  type NpcTablesConfig,
  type ShipCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { noShipMessage } from "./destruction.js";
import { clearPendingCombat } from "./npc.js";
import { resolvePendingEncounter } from "./encounterTelemetry.js";
import { getSmugglingConfig } from "./config.js";
import { dispatchEventAction } from "./events.js";
import { aggressorImmunityViolation } from "./pvpGates.js";
import { recordCreditFlow } from "@bbs/jobs";

export class DiplomacyError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_PENDING"
      | "WRONG_NPC_TYPE"
      | "INSUFFICIENT_CREDITS"
      | "ALIGNMENT_GATE"
      | "NO_ACTIVE_SHIP"
      | "BAD_COMMODITY"
      | "NO_SPACE"
      | "IMMUNE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockPendingEncounter(tx: Tx, playerId: string, expectType: string | null, now: Date) {
  const [player] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!player || player.leftAt) throw new DiplomacyError("NOT_IN_GALAXY", "Not in an active season");
    // Aggressor immunity (pvpGates): you cannot act against others from
    // behind a shield. See aggressorImmunityViolation for why this lives
    // centrally rather than per-caller.
    {
      const immune = aggressorImmunityViolation(player, now);
      if (immune) throw new DiplomacyError("IMMUNE", immune.message);
    }
  const [pending] = await tx.select().from(pendingCombat).where(eq(pendingCombat.playerId, playerId)).for("update");
  if (!pending || pending.expiresAt <= now) throw new DiplomacyError("NO_PENDING", "No encounter to negotiate with");
  // FOR UPDATE (open-items #8): every consumer of this helper settles the
  // contact — robTrader flips `alive` outright — so the row must be locked
  // before the liveness check, not read on a snapshot that can go stale while
  // we sit here. Player row is already held, so the order is player → npc.
  const [npc] = await tx.select().from(npcs).where(eq(npcs.id, pending.npcId)).for("update");
  if (!npc || !npc.alive) throw new DiplomacyError("NO_PENDING", "The contact has moved on");
  // You have to still be WITH the contact. A pending row survives movement,
  // so without this every consumer — bribe, surrender, jettison, scan, trade,
  // rob — acted at unlimited range: a playtest robbed a merchant 105 sectors
  // after walking away from it. `combat.confirm` has always enforced this via
  // initiateCombat's NOT_HERE; the negotiation paths never did.
  if (npc.galaxyId !== player.galaxyId || npc.sectorNumber !== player.sectorNumber) {
    throw new DiplomacyError("NO_PENDING", "The contact has moved on");
  }
  if (expectType && npc.npcType !== expectType) {
    throw new DiplomacyError("WRONG_NPC_TYPE", `That only works on ${expectType.toLowerCase()}s`);
  }
  return { player, pending, npc };
}

/**
 * Bribe a pirate for safe passage. Success clears the contact; failure
 * leaves the pending ambush live (commit it or run) — and pirates keep
 * the money either way.
 */
export async function bribePirate(
  db: Db,
  input: { playerId: string; config: DiplomacyConfig; rng: () => number; now?: Date }
): Promise<{ player: PlayerRow; success: boolean; cost: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player, npc } = await lockPendingEncounter(tx, input.playerId, "PIRATE", now);
    const cost = bribeCostForTier(input.config, npc.tier);
    if (player.credits < cost) throw new DiplomacyError("INSUFFICIENT_CREDITS", `The captain wants ${cost} credits`);
    const chance = bribeSuccessChance(input.config, input.config.pirateBribeBaseSuccess, player.alignment);
    const success = input.rng() < chance;
    const alignDelta = success ? input.config.alignBribeSuccess : input.config.alignBribeFail;
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - cost, alignment: applyAlignmentDeed(player.alignment, alignDelta) })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "bribes", amount: cost, now });
    if (success) {
      await resolvePendingEncounter(tx, { playerId: player.id, outcome: "bribed", now });
      await clearPendingCombat(tx, player.id);
    }
    return { player: updated!, success, cost };
  });
}

/** Cargo lots on the player's active ship, locked. Null ship = empty holds. */
async function lockActiveShipCargo(tx: Tx, playerId: string) {
  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)))
    .for("update");
  const lots = ship ? await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id)).for("update") : [];
  return { ship: ship ?? null, lots };
}

/** Apply a per-lot take: decrement, delete emptied rows. Returns units removed. */
async function applyCargoTake(tx: Tx, lots: Array<typeof shipCargo.$inferSelect>, take: number[]): Promise<number> {
  let removed = 0;
  for (let i = 0; i < lots.length; i++) {
    const lot = lots[i]!;
    const units = take[i] ?? 0;
    if (units <= 0) continue;
    removed += units;
    const where = and(
      eq(shipCargo.shipId, lot.shipId),
      eq(shipCargo.commodity, lot.commodity),
      eq(shipCargo.contraband, lot.contraband)
    );
    if (units >= lot.units) await tx.delete(shipCargo).where(where);
    else await tx.update(shipCargo).set({ units: lot.units - units }).where(where);
  }
  return removed;
}

/**
 * Surrender to a pirate: they take a config fraction of your cargo units
 * (proportionally across commodities, contraband included) — or, ONLY when
 * the holds are empty, a capped wallet fraction instead. Never both. No
 * fight, no alignment movement, no turn cost; the contact is consumed.
 */
export async function surrenderCargo(
  db: Db,
  input: { playerId: string; tables: NpcTablesConfig; now?: Date }
): Promise<{ player: PlayerRow; cargoTaken: number; creditsTaken: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player } = await lockPendingEncounter(tx, input.playerId, "PIRATE", now);
    const outs = encounterOutsOf(input.tables);
    const { lots } = await lockActiveShipCargo(tx, player.id);
    const plan = surrenderTake(lots, player.credits, outs);
    const cargoTaken = await applyCargoTake(tx, lots, plan.cargoTake);
    let updated = player;
    if (plan.creditsTake > 0) {
      const [row] = await tx
        .update(players)
        .set({ credits: player.credits - plan.creditsTake })
        .where(eq(players.id, player.id))
        .returning();
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "pirate_tribute", amount: plan.creditsTake, now });
      updated = row!;
    }
    await resolvePendingEncounter(tx, { playerId: player.id, outcome: "surrendered", now });
    await clearPendingCombat(tx, player.id);
    return { player: updated, cargoTaken, creditsTaken: plan.creditsTake };
  });
}

/**
 * Jettison a config fraction of your cargo as a distraction: the pirate
 * breaks off to scoop the pods. Always succeeds, no other penalty, no turn
 * cost; the contact is consumed.
 */
export async function jettisonCargo(
  db: Db,
  input: { playerId: string; tables: NpcTablesConfig; now?: Date }
): Promise<{ player: PlayerRow; unitsJettisoned: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player } = await lockPendingEncounter(tx, input.playerId, "PIRATE", now);
    const outs = encounterOutsOf(input.tables);
    const { lots } = await lockActiveShipCargo(tx, player.id);
    const unitsJettisoned = await applyCargoTake(tx, lots, proportionalCargoTake(lots, outs.jettisonCargoFraction));
    await resolvePendingEncounter(tx, { playerId: player.id, outcome: "jettisoned", now });
    await clearPendingCombat(tx, player.id);
    return { player, unitsJettisoned };
  });
}

/**
 * Jettison ALL contraband before a patrol scan: the pre-scan alternative to
 * submitToScan. Free — no fine, no alignment movement, no turn cost; the
 * patrol has nothing left to find and the contact is consumed.
 */
export async function jettisonContraband(
  db: Db,
  input: { playerId: string; now?: Date }
): Promise<{ player: PlayerRow; unitsJettisoned: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player } = await lockPendingEncounter(tx, input.playerId, "PATROL", now);
    const { lots } = await lockActiveShipCargo(tx, player.id);
    const unitsJettisoned = await applyCargoTake(tx, lots, contrabandOnlyTake(lots));
    await resolvePendingEncounter(tx, { playerId: player.id, outcome: "jettisoned", now });
    await clearPendingCombat(tx, player.id);
    return { player, unitsJettisoned };
  });
}

/** Trade with a wandering trader at the diplomacy markup over anchors. */
export async function tradeWithTrader(
  db: Db,
  input: {
    playerId: string;
    side: "buy" | "sell";
    commodity: string;
    units: number;
    config: DiplomacyConfig;
    market: MarketCatalog;
    shipCatalog: ShipCatalog;
    now?: Date;
  }
): Promise<{ player: PlayerRow; unitPrice: number; total: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player } = await lockPendingEncounter(tx, input.playerId, "TRADER", now);
    const commodity = input.market.commodities.find((c) => c.key === input.commodity);
    if (!commodity) throw new DiplomacyError("BAD_COMMODITY", `Unknown commodity: ${input.commodity}`);
    const anchor = Math.max(
      ...input.market.archetypes.map((a) => a.commodities[input.commodity]?.anchorBuy ?? 0)
    );
    // Trader convenience pricing: buy FROM them at markup; sell TO them below anchor.
    const unitPrice = input.side === "buy" ? Math.ceil(anchor * input.config.traderMarkup) : Math.floor(anchor / input.config.traderMarkup);
    const total = unitPrice * input.units;

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new DiplomacyError("NO_ACTIVE_SHIP", noShipMessage(player));

    if (input.side === "buy") {
      if (player.credits < total) throw new DiplomacyError("INSUFFICIENT_CREDITS", `Costs ${total} credits`);
      const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
      // Contraband lots aboard count at their real (mapsTo) volume.
      const { contraband } = await getSmugglingConfig(tx as never, player.galaxyId);
      const volumes = commodityVolumes(input.market, contraband);
      const used = cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
      // Effective capacity — one path (cargo_compressors bonus included).
      const capacity = effectiveHoldsOf(input.shipCatalog.classes.find((c) => c.key === ship.classKey), ship);
      if (used + input.units * commodity.volumePerUnit > capacity) throw new DiplomacyError("NO_SPACE", "Not enough cargo space");
      await tx
        .insert(shipCargo)
        .values({ shipId: ship.id, commodity: input.commodity, units: input.units, contraband: false })
        .onConflictDoUpdate({
          target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
          set: { units: (await import("drizzle-orm")).sql`${shipCargo.units} + ${input.units}` },
        });
    } else {
      const [lot] = await tx
        .select()
        .from(shipCargo)
        .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)))
        .for("update");
      if (!lot || lot.units < input.units) throw new DiplomacyError("BAD_COMMODITY", "Not enough cargo to sell");
      if (lot.units === input.units) {
        await tx
          .delete(shipCargo)
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)));
      } else {
        await tx
          .update(shipCargo)
          .set({ units: lot.units - input.units })
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)));
      }
    }
    const creditsDelta = input.side === "buy" ? -total : total;
    const standing = { ...((player.standing ?? {}) as Record<string, number>) };
    standing.guild = (standing.guild ?? 0) + 1; // honest commerce is honest commerce
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits + creditsDelta, standing })
      .where(eq(players.id, player.id))
      .returning();
    await resolvePendingEncounter(tx, { playerId: player.id, outcome: "traded", now });
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: input.side === "buy" ? "npc_trade_buy" : "npc_trade_sell", amount: total, now });
    await clearPendingCombat(tx, player.id); // deal done, trader moves on
    return { player: updated!, unitPrice, total };
  });
}

/**
 * Rob a trader (deep criminals only). Success loots a tier purse and the
 * trader flees; failure = the trader fights (pending stays live).
 */
export async function robTrader(
  db: Db,
  input: { playerId: string; config: DiplomacyConfig; rng: () => number; now?: Date }
): Promise<{ player: PlayerRow; success: boolean; loot: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player, npc } = await lockPendingEncounter(tx, input.playerId, "TRADER", now);
    if (player.alignment > input.config.robAlignmentGate) {
      throw new DiplomacyError("ALIGNMENT_GATE", "You lack the reputation for open piracy");
    }
    const success = input.rng() < input.config.robBaseSuccess;
    const loot = success ? robPurseForTier(input.config, npc.tier) : 0;
    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits + loot,
        alignment: applyAlignmentDeed(player.alignment, input.config.alignRob),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "npc_loot", amount: loot, now });
    if (success) {
      await resolvePendingEncounter(tx, { playerId: player.id, outcome: "robbed", now });
      await clearPendingCombat(tx, player.id);
      await tx.update(npcs).set({ alive: false }).where(eq(npcs.id, npc.id)); // fled the sector
    }
    return { player: updated!, success, loot };
  });
}

/**
 * Submit to a patrol's voluntary scan: clean holds earn goodwill (+2);
 * contraband aboard runs the smuggling seizure stack via the caller.
 * Returns whether contraband was found — the router chains the seizure.
 */
export async function submitToScan(
  db: Db,
  input: { playerId: string; config: DiplomacyConfig; now?: Date }
): Promise<{ player: PlayerRow; clean: boolean; alignmentDelta: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player } = await lockPendingEncounter(tx, input.playerId, "PATROL", now);
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
    const lots = ship
      ? await tx
          .select()
          .from(shipCargo)
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.contraband, true)))
      : [];
    const clean = lots.length === 0;
    if (clean) {
      const [updated] = await tx
        .update(players)
        .set({ alignment: applyAlignmentDeed(player.alignment, input.config.alignCleanScan) })
        .where(eq(players.id, player.id))
        .returning();
      await resolvePendingEncounter(tx, { playerId: player.id, outcome: "scanned", now });
      await clearPendingCombat(tx, player.id);
      await dispatchEventAction(tx, updated!, "scan_complete", { location: player.sectorNumber }, now);
      // The APPLIED delta (post-clamp) — the client toast quotes this.
      return { player: updated!, clean: true, alignmentDelta: updated!.alignment - player.alignment };
    }
    // Dirty: contraband seized (voluntary submission = certain discovery),
    // −5 alignment (the transit-bust rate, not the sale rate).
    if (ship) await tx.delete(shipCargo).where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.contraband, true)));
    const [updated] = await tx
      .update(players)
      .set({ alignment: applyAlignmentDeed(player.alignment, -5) })
      .where(eq(players.id, player.id))
      .returning();
    await resolvePendingEncounter(tx, { playerId: player.id, outcome: "scanned", now });
    await clearPendingCombat(tx, player.id);
    return { player: updated!, clean: false, alignmentDelta: updated!.alignment - player.alignment };
  });
}

/** Bribe a federation patrol to skip the scan. Failure fines you AND scans anyway. */
export async function bribePatrol(
  db: Db,
  input: { playerId: string; config: DiplomacyConfig; rng: () => number; now?: Date }
): Promise<{ player: PlayerRow; success: boolean; fine: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player } = await lockPendingEncounter(tx, input.playerId, "PATROL", now);
    const chance = bribeSuccessChance(input.config, input.config.fedBribeBaseSuccess, player.alignment);
    const success = input.rng() < chance;
    if (success) {
      const [updated] = await tx
        .update(players)
        .set({ alignment: applyAlignmentDeed(player.alignment, input.config.alignBribeSuccess) })
        .where(eq(players.id, player.id))
        .returning();
      await resolvePendingEncounter(tx, { playerId: player.id, outcome: "bribed", now });
      await clearPendingCombat(tx, player.id);
      return { player: updated!, success: true, fine: 0 };
    }
    const fine = Math.min(player.credits, input.config.fedBribeFailFine);
    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits - fine,
        alignment: applyAlignmentDeed(player.alignment, input.config.alignBribeFail),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "fines", amount: fine, now });
    // Pending stays live: the patrol WILL have its look (submitToScan or fight).
    return { player: updated!, success: false, fine };
  });
}
