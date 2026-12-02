/**
 * Epic ascension and re-commission.
 *
 * Ascension: an epic is commissioned at T5 and counts as the highest hull
 * tier its OWNER's gates clear — T6 at the T6 hull gate (L85), T7 at the T7
 * gate (Legend 5) — with stats following its line (ship-catalog-defaults
 * generates every family row from the line templates). The ship records
 * the tier it has reached through its class key (the family row), because
 * every read path resolves a hull by class key and the stored stat columns
 * must absorb the base-stat delta anyway: `epicAscendedStats` moves each
 * column by exactly the change in its stored ceiling, purchased rungs carry
 * over by count, damage stays damage.
 *
 * WHEN: on the owner's first successful mutation past the gate (the
 * playerProcedure post-mutation sweep — XP only grows through mutations
 * and the worker faucets, and the next mutation catches those), at
 * commission and at re-commission. Ascension only ratchets UP: XP never
 * falls within a season, so an epic never has to descend.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { players, ships, type Db } from "@bbs/db";
import {
  DEFAULT_SHIP_CATALOG,
  HULL_MAX_TIER,
  epicAscendedStats,
  epicFamilyOf,
  epicRowAt,
  epicTierFor,
  type ProgressionConfig,
  type ShipCatalog,
  type ShipClassRow,
} from "@bbs/domain";
import { getProgressionConfig, getShipCatalog } from "./config.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The family row a captain with `xp` should fly a given epic as (null = unknown family). */
export function epicClassFor(catalog: ShipCatalog, progression: ProgressionConfig, family: string, xp: number): ShipClassRow | null {
  return epicRowAt(catalog, family, epicTierFor(progression, xp));
}

export interface EpicAscension {
  shipId: string;
  from: string;
  to: string;
  tier: number;
}

/**
 * Ascend every epic this player holds to the tier their XP earns. Locks the
 * epic ship rows (FOR UPDATE) so concurrent damage/upgrades can't be lost.
 * Idempotent; returns what moved.
 */
export async function ascendPlayerEpics(
  tx: Tx,
  player: { id: string; xp: number },
  catalog: ShipCatalog,
  progression: ProgressionConfig
): Promise<EpicAscension[]> {
  const epicKeys = catalog.classes.filter((c) => c.epic && c.tier < HULL_MAX_TIER).map((c) => c.key);
  if (epicKeys.length === 0) return [];
  const rows = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), inArray(ships.classKey, epicKeys)))
    .for("update");
  const moved: EpicAscension[] = [];
  for (const ship of rows) {
    const from = catalog.classes.find((c) => c.key === ship.classKey);
    if (!from?.epic) continue;
    const to = epicClassFor(catalog, progression, epicFamilyOf(from), player.xp);
    if (!to || to.tier <= from.tier) continue; // ratchet: never descend
    const stats = epicAscendedStats(from, to, ship);
    await tx
      .update(ships)
      .set({ classKey: to.key, ...stats })
      .where(eq(ships.id, ship.id));
    moved.push({ shipId: ship.id, from: from.key, to: to.key, tier: to.tier });
  }
  return moved;
}

/** Family (commission key) → highest tier of that epic this player holds. */
export async function heldEpicFamilies(db: Db | Tx, playerId: string, catalog: ShipCatalog): Promise<Map<string, number>> {
  const epicKeys = catalog.classes.filter((c) => c.epic).map((c) => c.key);
  const held = new Map<string, number>();
  if (epicKeys.length === 0) return held;
  const rows = await db
    .select({ classKey: ships.classKey })
    .from(ships)
    .where(and(eq(ships.playerId, playerId), inArray(ships.classKey, epicKeys)));
  for (const r of rows) {
    const cls = catalog.classes.find((c) => c.key === r.classKey)!;
    const family = epicFamilyOf(cls);
    held.set(family, Math.max(held.get(family) ?? 0, cls.tier));
  }
  return held;
}

/**
 * Lay down an epic hull for a (LOCKED) player: the family row their XP earns,
 * at that row's base stats, inactive in the garage, never sold. THE one
 * commission path — the goal claim and the paid re-commission both call it.
 */
export async function commissionEpicHull(
  tx: Tx,
  player: { id: string; xp: number },
  catalog: ShipCatalog,
  progression: ProgressionConfig,
  commission: ShipClassRow
) {
  const shipClass = epicClassFor(catalog, progression, epicFamilyOf(commission), player.xp) ?? commission;
  const [ship] = await tx
    .insert(ships)
    .values({
      playerId: player.id,
      classKey: shipClass.key,
      name: shipClass.name,
      active: false,
      ...shipClass.baseStats,
      upgrades: {},
      purchasePrice: 0, // commissioned, never sold
    })
    .returning();
  return { ship: ship!, shipClass };
}

/** Epic keys that can still ascend, from the shipped catalog — the sweep's cheap pre-filter. */
const ASCENDABLE_DEFAULT_KEYS = DEFAULT_SHIP_CATALOG.classes.filter((c) => c.epic && c.tier < HULL_MAX_TIER).map((c) => c.key);

/**
 * The post-mutation sweep (playerProcedure): one indexed read that is empty
 * for every captain without an ascendable epic; only an epic holder pays for
 * the catalog/progression reads and the locked ascension.
 */
export async function ascendEpicsForUser(db: Db, userId: string): Promise<EpicAscension[]> {
  const holders = await db
    .select({ playerId: players.id, galaxyId: players.galaxyId })
    .from(ships)
    .innerJoin(players, eq(players.id, ships.playerId))
    .where(and(eq(players.userId, userId), isNull(players.leftAt), inArray(ships.classKey, ASCENDABLE_DEFAULT_KEYS)))
    .limit(1);
  const holder = holders[0];
  if (!holder) return [];
  const [catalog, progression] = await Promise.all([getShipCatalog(db, holder.galaxyId), getProgressionConfig(db, holder.galaxyId)]);
  return db.transaction(async (tx: Tx) => {
    const [locked] = await tx.select({ id: players.id, xp: players.xp }).from(players).where(eq(players.id, holder.playerId)).for("update");
    if (!locked) return [];
    return ascendPlayerEpics(tx, locked, catalog, progression);
  });
}
