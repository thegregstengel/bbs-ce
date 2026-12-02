/**
 * Starbase repository — the deferred starbase legs (walkthrough item 23):
 * credit vault, item vault, corp ship pool.
 *
 * Doctrine (v1-faithful):
 * - Vaults are OWNER-ONLY — even corp-mates never touch them (v1 doctrine).
 *   Deposit/withdraw only while the owner's active ship is in the starbase
 *   planet's sector. Wallet↔vault only (never the bank). Vault contents are
 *   NOT lootable in combat and NOT seized by anything — but they ride the
 *   planet row, so planet capture transfers them intact to the new owner.
 * - Item vault stores CONSUMABLE inventory items only (the items catalog —
 *   deployables are not inventory in 2.0).
 * - The ship pool lives ONLY at a corp starbase (starbase whose owner is in
 *   a corp). Donate any non-active owned ship in-sector: it converts to a
 *   stored spec (class/upgrades/drives/StarNav preserved), cargo DELETED.
 *   Any member of the CURRENT owner's corp claims in-sector: the ship
 *   materializes in their garage INACTIVE and empty. On capture the pool
 *   transfers with the starbase; a corpless captor holds it orphaned but
 *   intact (claimable once a corp forms around the new owner).
 */
import { and, eq } from "drizzle-orm";
import { outboxEvents, planets, players, pooledShips, ships, type Db } from "@bbs/db";
import type { ItemsCatalog, ShipCatalog } from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import type { PlanetRow } from "./planets.js";
import { inventoryOf } from "./items.js";

export class StarbaseError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_SUCH_PLANET"
      | "NOT_HERE"
      | "NO_STARBASE"
      | "NOT_YOURS"
      | "NO_ACTIVE_SHIP"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_ITEMS"
      | "UNKNOWN_ITEM"
      | "NOT_CORP_STARBASE"
      | "NOT_CORP_MEMBER"
      | "NO_SUCH_SHIP"
      | "SHIP_ACTIVE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type PooledShipRow = typeof pooledShips.$inferSelect;

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new StarbaseError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

/** Lock the planet and require a starbase; colocation checked by callers as needed. */
async function lockStarbase(tx: Tx, player: PlayerRow, planetId: string): Promise<PlanetRow> {
  const [planet] = await tx
    .select()
    .from(planets)
    .where(and(eq(planets.id, planetId), eq(planets.galaxyId, player.galaxyId)))
    .for("update");
  if (!planet) throw new StarbaseError("NO_SUCH_PLANET", "No such planet");
  if (!planet.isStarbase) throw new StarbaseError("NO_STARBASE", "There is no starbase on this planet");
  return planet;
}

/** Vault access = owner + in-sector + an active ship parked with you (v1 doctrine). */
async function requireVaultAccess(tx: Tx, player: PlayerRow, planet: PlanetRow): Promise<void> {
  if (planet.ownerPlayerId !== player.id) {
    throw new StarbaseError("NOT_YOURS", "Starbase vaults open for the owner alone — corp-mates included");
  }
  if (planet.sectorNumber !== player.sectorNumber) {
    throw new StarbaseError("NOT_HERE", "Your ship must be in the starbase's sector");
  }
  const [ship] = await tx
    .select({ id: ships.id })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  if (!ship) throw new StarbaseError("NO_ACTIVE_SHIP", "No active ship");
}

/** Wallet↔vault credit transfer (never the bank). Unlimited vault capacity. */
export async function vaultCreditTransfer(
  db: Db,
  input: { playerId: string; planetId: string; amount: number; direction: "deposit" | "withdraw" }
): Promise<{ player: PlayerRow; vaultCredits: number }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockStarbase(tx, player, input.planetId);
    await requireVaultAccess(tx, player, planet);

    let wallet = player.credits;
    let vault = planet.vaultCredits;
    if (input.direction === "deposit") {
      if (wallet < input.amount) throw new StarbaseError("INSUFFICIENT_CREDITS", "Not that many credits in your wallet");
      wallet -= input.amount;
      vault += input.amount;
    } else {
      if (vault < input.amount) throw new StarbaseError("INSUFFICIENT_CREDITS", "The vault does not hold that much");
      wallet += input.amount;
      vault -= input.amount;
    }

    // ledger-exempt: wallet <-> starbase vault (transfer).
    await tx.update(planets).set({ vaultCredits: vault }).where(eq(planets.id, planet.id));
    const [updated] = await tx.update(players).set({ credits: wallet }).where(eq(players.id, player.id)).returning();
    return { player: updated!, vaultCredits: vault };
  });
}

/** Inventory↔vault item transfer — consumable catalog items only. */
export async function vaultItemTransfer(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    itemKey: string;
    quantity: number;
    direction: "deposit" | "withdraw";
    catalog: ItemsCatalog;
  }
): Promise<{ player: PlayerRow; vaultItems: Record<string, number> }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockStarbase(tx, player, input.planetId);
    await requireVaultAccess(tx, player, planet);

    const vault = { ...(planet.vaultItems as Record<string, number>) };
    const inventory = inventoryOf(player);
    if (input.direction === "deposit") {
      // Deposits validate against the live catalog — only consumables vault.
      if (!input.catalog.items.some((i) => i.key === input.itemKey)) {
        throw new StarbaseError("UNKNOWN_ITEM", `The vault does not accept ${input.itemKey}`);
      }
      if ((inventory[input.itemKey] ?? 0) < input.quantity) {
        throw new StarbaseError("INSUFFICIENT_ITEMS", "Not that many aboard");
      }
      inventory[input.itemKey] = inventory[input.itemKey]! - input.quantity;
      vault[input.itemKey] = (vault[input.itemKey] ?? 0) + input.quantity;
    } else {
      // Withdrawals go by vault contents (catalog may have shifted under config).
      if ((vault[input.itemKey] ?? 0) < input.quantity) {
        throw new StarbaseError("INSUFFICIENT_ITEMS", "The vault does not hold that many");
      }
      vault[input.itemKey] = vault[input.itemKey]! - input.quantity;
      if (vault[input.itemKey] === 0) delete vault[input.itemKey];
      inventory[input.itemKey] = (inventory[input.itemKey] ?? 0) + input.quantity;
    }

    await tx.update(planets).set({ vaultItems: vault }).where(eq(planets.id, planet.id));
    const [updated] = await tx.update(players).set({ inventory }).where(eq(players.id, player.id)).returning();
    return { player: updated!, vaultItems: vault };
  });
}

/** The corp whose starbase this is — derives from the CURRENT owner (no denorm). */
async function corpOfStarbase(tx: Tx, planet: PlanetRow): Promise<string | null> {
  if (!planet.ownerPlayerId) return null;
  const [owner] = await tx.select({ corpId: players.corpId }).from(players).where(eq(players.id, planet.ownerPlayerId)).limit(1);
  return owner?.corpId ?? null;
}

/** Pool access = corp starbase + member of that corp + in-sector. */
async function requirePoolAccess(tx: Tx, player: PlayerRow, planet: PlanetRow): Promise<string> {
  const corpId = await corpOfStarbase(tx, planet);
  if (!corpId) throw new StarbaseError("NOT_CORP_STARBASE", "The ship pool operates only at a corp starbase");
  if (player.corpId !== corpId) throw new StarbaseError("NOT_CORP_MEMBER", "The pool serves the owning corporation's members");
  if (planet.sectorNumber !== player.sectorNumber) {
    throw new StarbaseError("NOT_HERE", "Your ship must be in the starbase's sector");
  }
  return corpId;
}

/**
 * Donate a non-active owned ship to the pool: the hull converts to a stored
 * spec (class/upgrades/drives/StarNav preserved); CARGO IS DELETED (the
 * ships-row delete cascades ship_cargo — v1 guide: "empty it first").
 */
export async function donateShipToPool(
  db: Db,
  input: { playerId: string; planetId: string; shipId: string }
): Promise<{ pooled: PooledShipRow }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockStarbase(tx, player, input.planetId);
    await requirePoolAccess(tx, player, planet);

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.id, input.shipId), eq(ships.playerId, player.id)))
      .for("update");
    if (!ship) throw new StarbaseError("NO_SUCH_SHIP", "No such ship in your garage");
    if (ship.active) throw new StarbaseError("SHIP_ACTIVE", "Your active ship cannot be donated — switch first");

    const [pooled] = await tx
      .insert(pooledShips)
      .values({
        galaxyId: player.galaxyId,
        planetId: planet.id,
        donorPlayerId: player.id,
        donorHandle: player.handle,
        classKey: ship.classKey,
        name: ship.name,
        holds: ship.holds,
        shields: ship.shields,
        fighters: ship.fighters,
        torps: ship.torps,
        hull: ship.hull,
        upgrades: ship.upgrades,
        equippedItems: ship.equippedItems,
      })
      .returning();
    await tx.delete(ships).where(eq(ships.id, ship.id)); // cargo rows cascade — deleted, as warned

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "ShipDonatedToPool",
      payload: { planetId: planet.id, classKey: ship.classKey, name: ship.name },
    });
    return { pooled: pooled! };
  });
}

/** Claim a pooled ship: it materializes in the claimant's garage INACTIVE and empty. */
export async function claimShipFromPool(
  db: Db,
  input: { playerId: string; planetId: string; pooledShipId: string }
): Promise<{ ship: typeof ships.$inferSelect }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockStarbase(tx, player, input.planetId);
    await requirePoolAccess(tx, player, planet);

    const [pooled] = await tx
      .select()
      .from(pooledShips)
      .where(and(eq(pooledShips.id, input.pooledShipId), eq(pooledShips.planetId, planet.id)))
      .for("update");
    if (!pooled) throw new StarbaseError("NO_SUCH_SHIP", "That ship is no longer in the pool");

    const [ship] = await tx
      .insert(ships)
      .values({
        playerId: player.id,
        classKey: pooled.classKey,
        name: pooled.name,
        active: false, // arrives in the garage — switch to it at a storage point
        holds: pooled.holds,
        shields: pooled.shields,
        fighters: pooled.fighters,
        torps: pooled.torps,
        hull: pooled.hull,
        upgrades: pooled.upgrades,
        equippedItems: pooled.equippedItems,
        purchasePrice: 0, // claimed from the corp pool — no charge in scope
      })
      .returning();
    await tx.delete(pooledShips).where(eq(pooledShips.id, pooled.id));

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "ShipClaimedFromPool",
      payload: { planetId: planet.id, classKey: pooled.classKey, name: pooled.name, donorHandle: pooled.donorHandle },
    });
    return { ship: ship! };
  });
}

/**
 * Read model for the client's starbase section: vault (owner only), the
 * consumables catalog (so the client renders chips without a mirror), and
 * the pool listing (members of the owning corp only). Nulls = hide the card.
 */
export async function getStarbaseInfo(
  db: Db,
  input: { playerId: string; planetId: string; itemsCatalog: ItemsCatalog; shipCatalog: ShipCatalog }
): Promise<{
  planetId: string;
  isStarbase: boolean;
  inSector: boolean;
  isOwner: boolean;
  corpStarbase: boolean;
  vault: { credits: number; items: Record<string, number> } | null;
  itemCatalog: Array<{ key: string; name: string }>;
  pool: Array<{
    id: string;
    name: string;
    classKey: string;
    className: string;
    tier: number;
    holds: number;
    shields: number;
    fighters: number;
    torps: number;
    hull: number;
    donorHandle: string;
  }> | null;
}> {
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player || player.leftAt) throw new StarbaseError("NOT_IN_GALAXY", "Not in an active season");
  const [planet] = await db
    .select()
    .from(planets)
    .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)))
    .limit(1);
  if (!planet) throw new StarbaseError("NO_SUCH_PLANET", "No such planet");

  const isOwner = planet.ownerPlayerId === player.id;
  const inSector = planet.sectorNumber === player.sectorNumber;
  let corpId: string | null = null;
  if (planet.isStarbase && planet.ownerPlayerId) {
    const [owner] = await db.select({ corpId: players.corpId }).from(players).where(eq(players.id, planet.ownerPlayerId)).limit(1);
    corpId = owner?.corpId ?? null;
  }
  const poolVisible = planet.isStarbase && !!corpId && player.corpId === corpId;

  let pool: Awaited<ReturnType<typeof getStarbaseInfo>>["pool"] = null;
  if (poolVisible) {
    const rows = await db.select().from(pooledShips).where(eq(pooledShips.planetId, planet.id));
    pool = rows.map((r) => {
      const cls = input.shipCatalog.classes.find((c) => c.key === r.classKey);
      return {
        id: r.id,
        name: r.name,
        classKey: r.classKey,
        className: cls?.name ?? r.classKey,
        tier: cls?.tier ?? 1,
        holds: r.holds,
        shields: r.shields,
        fighters: r.fighters,
        torps: r.torps,
        hull: r.hull,
        donorHandle: r.donorHandle,
      };
    });
  }

  return {
    planetId: planet.id,
    isStarbase: planet.isStarbase,
    inSector,
    isOwner,
    corpStarbase: !!corpId,
    vault:
      planet.isStarbase && isOwner
        ? { credits: planet.vaultCredits, items: { ...(planet.vaultItems as Record<string, number>) } }
        : null,
    itemCatalog: input.itemsCatalog.items.map((i) => ({ key: i.key, name: i.name })),
    pool,
  };
}
