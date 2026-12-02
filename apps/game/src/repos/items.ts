/**
 * Items repository — consumable inventory (v1 blackmarket consumables +
 * security personnel), ship cloaking, and planetary garrison staffing.
 * Starbase vaults + corp pooled ships live in starbase.ts (item 23).
 */
import { and, eq } from "drizzle-orm";
import { outboxEvents, planets, players, ports, ships, type Db } from "@bbs/db";
import {
  applyAlignmentDeed,
  canUseCorpGarrison,
  cloakExpiry,
  isRetiredItem,
  isShipCloakItem,
  SHIP_CLOAK_ITEM_KEY,
  garrisonCapFor,
  type FactionConfig,
  type ItemsCatalog,
  type PlanetConfig,
  type PlanetStructures,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { assertDockedForMutation } from "./docking.js";
import { spendTurns } from "./turns.js";
import { accessOf, corpPoliciesOf, corpRoleOf } from "./corpAccess.js";
import { recordCreditFlow } from "@bbs/jobs";

/**
 * Typo guard on a single purchase. Deliberately NOT a game rule — see the
 * comment at the call site. High enough that no honest order hits it.
 */
export const ITEM_PURCHASE_SANITY_MAX = 50_000;

export class ItemsError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "UNKNOWN_ITEM"
      | "NO_VENDOR"
      | "BAD_QUANTITY"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_ITEMS"
      | "ALREADY_CLOAKED"
      | "NOT_YOURS"
      | "GARRISON_CAP"
      | "NOT_HERE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function inventoryOf(player: PlayerRow): Record<string, number> {
  return { ...((player.inventory ?? {}) as Record<string, number>) };
}

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new ItemsError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

export async function buyItem(
  db: Db,
  input: {
    playerId: string;
    key: string;
    quantity: number;
    catalog: ItemsCatalog;
    /** Archetypes carrying the item's required service (router resolves from the market catalog). */
    serviceArchetypes?: string[];
  }
): Promise<{ player: PlayerRow; cost: number }> {
  const item = input.catalog.items.find((i) => i.key === input.key);
  if (!item) throw new ItemsError("UNKNOWN_ITEM", `Unknown item: ${input.key}`);
  // Retired items stay in the catalog (holders keep theirs) but nobody sells them.
  if (isRetiredItem(item.key)) throw new ItemsError("NO_VENDOR", `${item.name} is no longer sold`);
  // No per-transaction cap. `maxPerTxn` was never a scarcity mechanic —
  // nothing stopped you buying the limit and immediately buying it again, so
  // it only ever made you tap the button repeatedly. What genuinely bounds
  // deployables is `sectorCap`/`playerCap` at DEPLOY time (conflict spec §4),
  // and those are untouched.
  //
  // The upper bound that remains is a fat-finger guard, not a rule: it stops
  // a stray keystroke turning into a six-figure spend. Cargo space, planet
  // storage and your wallet are the real limits.
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > ITEM_PURCHASE_SANITY_MAX) {
    throw new ItemsError("BAD_QUANTITY", `Buy between 1 and ${ITEM_PURCHASE_SANITY_MAX.toLocaleString()} at a time`);
  }
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const portRows = await tx
      .select({ archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    if (portRows.length === 0) throw new ItemsError("NO_VENDOR", "No vendor in this sector");
    if (item.requiresService && !portRows.some((p) => (input.serviceArchetypes ?? []).includes(p.archetype))) {
      throw new ItemsError("NO_VENDOR", `${item.name} is only sold where the ${item.requiresService} service operates`);
    }

    const cost = item.price * input.quantity;
    if (player.credits < cost) throw new ItemsError("INSUFFICIENT_CREDITS", `Costs ${cost} credits`);
    const inventory = inventoryOf(player);
    inventory[item.key] = (inventory[item.key] ?? 0) + input.quantity;
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - cost, inventory })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "item_purchase", amount: cost });
    return { player: updated!, cost };
  });
}

/**
 * Activate a ship cloak: consume one device, hidden for a FIXED window from
 * activation (owner ruling 2026-08-04 — `items.shipCloakHours`, default 2h).
 * It used to expire at the next 4h world boundary, so the same device bought
 * anywhere from 4 hours to one minute of cover.
 */
export async function activateCloak(
  db: Db,
  input: {
    playerId: string;
    catalog: ItemsCatalog;
    /**
     * #381 cloak tier: which ship-cloak device to burn (base 2h, 8h, 24h).
     * Omitted (every pre-tier client) = the base device, as before.
     */
    itemKey?: string;
    now?: Date;
  }
): Promise<{ player: PlayerRow; cloakedUntil: Date }> {
  const now = input.now ?? new Date();
  const key = input.itemKey ?? SHIP_CLOAK_ITEM_KEY;
  const item = input.catalog.items.find((i) => i.key === key);
  if (key !== SHIP_CLOAK_ITEM_KEY && (!item || !isShipCloakItem(item))) {
    throw new ItemsError("UNKNOWN_ITEM", `${key} is not a ship cloaking device`);
  }
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (player.cloakedUntil && player.cloakedUntil > now) throw new ItemsError("ALREADY_CLOAKED", "Already cloaked");
    const inventory = inventoryOf(player);
    if ((inventory[key] ?? 0) < 1) {
      throw new ItemsError("INSUFFICIENT_ITEMS", `No ${item?.name ?? "ship cloaking device"} aboard`);
    }
    inventory[key] = inventory[key]! - 1;
    // One expiry truth: the tier's hours, else the season's shipCloakHours.
    const cloakedUntil = cloakExpiry(now, input.catalog, item);
    const [updated] = await tx
      .update(players)
      .set({ inventory, cloakedUntil })
      .where(eq(players.id, player.id))
      .returning();
    return { player: updated!, cloakedUntil };
  });
}

/** v1 #815: ANY action drops the cloak. Call inside acting transactions. */
export async function breakCloak(tx: Tx, playerId: string): Promise<void> {
  await tx.update(players).set({ cloakedUntil: null }).where(and(eq(players.id, playerId)));
}

/**
 * Launch the active ship off any planet (v1 #1006/#1007). Every relocation
 * path calls this — a landed flag that survives the trip hides the arrival
 * and keeps landing protection — and so does every HOSTILE act (#407): the
 * landing shield is for hiding, not for striking from behind. Planet
 * minelaying from the garrison is not hostile in this sense and keeps you landed.
 */
export async function autoLaunch(tx: Tx, playerId: string): Promise<void> {
  await tx.update(ships).set({ landedOnPlanet: null }).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

/**
 * Jettison Mining Workers (factions spec §2 deed; v1 jettisonWorkersV1):
 * vent `quantity` workers from inventory, applying
 * `factions.jettisonWorkerAlignment` (−10) PER worker through THE clamped
 * deed path. The designed fast lever toward Pirate. Anywhere in space, no
 * dock needed. Turn cost is `turn_costs.jettisonWorkers` (shipped 0 — v1
 * parity). No faction standing moves: §3 standing is earned by service to a
 * side, and spacing your own crew serves nobody. Like every deliberate act
 * it drops the cloak (v1 #815).
 *
 * `alignmentDelta` is what the clamp actually APPLIED (a captain at −995
 * jettisoning 3 moves −5, not −30) — the client shows this, never N×10.
 */
export async function jettisonWorkers(
  db: Db,
  input: { playerId: string; quantity: number; factionConfig: FactionConfig; turnCost: number; now?: Date }
): Promise<{ player: PlayerRow; jettisoned: number; alignmentDelta: number; workersRemaining: number }> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1) {
    throw new ItemsError("BAD_QUANTITY", "Jettison at least one worker");
  }
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const inventory = inventoryOf(player);
    const aboard = inventory.mining_workers ?? 0;
    if (aboard < 1) throw new ItemsError("INSUFFICIENT_ITEMS", "No mining workers aboard");
    if (input.quantity > aboard) {
      throw new ItemsError("INSUFFICIENT_ITEMS", `Only ${aboard} mining worker${aboard === 1 ? "" : "s"} aboard`);
    }
    const turnFields = await spendTurns(tx, player, input.turnCost, now);
    inventory.mining_workers = aboard - input.quantity;
    const alignment = applyAlignmentDeed(player.alignment, input.quantity * input.factionConfig.jettisonWorkerAlignment);
    const [updated] = await tx
      .update(players)
      // cloakedUntil: null IS breakCloak, folded into the one UPDATE.
      .set({ ...turnFields, inventory, alignment, cloakedUntil: null })
      .where(eq(players.id, player.id))
      .returning();
    return {
      player: updated!,
      jettisoned: input.quantity,
      alignmentDelta: updated!.alignment - player.alignment,
      workersRemaining: inventory.mining_workers,
    };
  });
}

/** Deploy security personnel from inventory into a planet's garrison (v1 garrisonV1). */
export async function garrisonPlanet(
  db: Db,
  input: { playerId: string; planetId: string; quantity: number; direction: "deploy" | "withdraw"; planetConfig: PlanetConfig }
): Promise<{ player: PlayerRow; garrison: number }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const [planet] = await tx
      .select()
      .from(planets)
      .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)))
      .for("update");
    if (!planet) throw new ItemsError("NOT_YOURS", "No such planet");
    // Owner always; corpmates per canUseCorpGarrison (#409): anyone may
    // deploy, withdrawing needs rank or the corp's planet.build toggle.
    const access = await accessOf(tx, planet, player);
    if (!access.isOwner) {
      if (!access.isCorpMember) throw new ItemsError("NOT_YOURS", "Only the owner and their corp staff the garrison");
      const [role, policies] = await Promise.all([corpRoleOf(tx, access.corpId!, player.id), corpPoliciesOf(tx, access.corpId!)]);
      if (!canUseCorpGarrison(role, policies, input.direction)) {
        throw new ItemsError("NOT_YOURS", "The corp policy doesn't let members withdraw from a corpmate's garrison");
      }
    }
    if (planet.sectorNumber !== player.sectorNumber) throw new ItemsError("NOT_HERE", "You must be at the planet");

    const inventory = inventoryOf(player);
    let garrison = planet.garrison;
    if (input.direction === "deploy") {
      if ((inventory.security_fighters ?? 0) < input.quantity) {
        throw new ItemsError("INSUFFICIENT_ITEMS", "Not enough security personnel aboard");
      }
      const cap = garrisonCapFor(input.planetConfig, planet.structures as PlanetStructures);
      if (garrison + input.quantity > cap) throw new ItemsError("GARRISON_CAP", `Garrison cap is ${cap}`);
      inventory.security_fighters = inventory.security_fighters! - input.quantity;
      garrison += input.quantity;
    } else {
      if (garrison < input.quantity) throw new ItemsError("INSUFFICIENT_ITEMS", "The garrison is not that large");
      inventory.security_fighters = (inventory.security_fighters ?? 0) + input.quantity;
      garrison -= input.quantity;
    }
    await tx.update(planets).set({ garrison }).where(eq(planets.id, planet.id));
    const [updated] = await tx.update(players).set({ inventory }).where(eq(players.id, player.id)).returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "GarrisonChanged",
      payload: { planetId: planet.id, garrison, direction: input.direction, quantity: input.quantity },
    });
    return { player: updated!, garrison };
  });
}
