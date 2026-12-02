/**
 * Luxury catalog repository (#380) — the storefront, the purchase path, and
 * the three read-side hooks other systems consult:
 *
 * - `forgedCredentialPortId` → docking.ts's alignment gate (forged papers).
 * - `hasFullHoldCloak`       → smuggling.ts's patrol customs scan.
 * - `hasHullSwapBay`         → ship.ts's switchShip (cargo moves across).
 *
 * The second module slot needs no hook: it is `upgrades.extraModule` on the
 * hull row, read by the one maxStats/effective-holds path (domain).
 *
 * Every purchase is a credit SINK (`luxury_purchase`), season-scoped by
 * construction (rows hang off this season's player/ship rows).
 */
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { playerLuxuries, players, ports, ships, type Db } from "@bbs/db";
import {
  LUXURY_ITEM_KEYS,
  REGISTRY_ARCHETYPES,
  isLuxuryItemKey,
  isSecondSlotModule,
  luxuryExpiry,
  luxuryLegendDenial,
  luxuryMinLegend,
  normalizeTech,
  legendRankOf,
  SECOND_SLOT_MODULES,
  type LuxuryCatalog,
  type LuxuryItemKey,
  type LuxuryItemRow,
  type ProgressionConfig,
} from "@bbs/domain";
import { recordCreditFlow } from "@bbs/jobs";
import type { PlayerRow } from "./players.js";
import { assertDockedForMutation } from "./docking.js";

export class LuxuryError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "UNKNOWN_ITEM"
      | "CATALOG_CLOSED"
      | "NOT_SOLD_HERE"
      | "LEGEND_GATE"
      | "ALREADY_OWNED"
      | "NEEDS_MODULE"
      | "BAD_TARGET"
      | "NO_ACTIVE_SHIP"
      | "INSUFFICIENT_CREDITS",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTx = Db | Tx;

const MODULE_NAMES: Record<string, string> = { cargo_compressors: "Cargo Compressors", shield_booster: "Shield Booster" };

// ---------------------------------------------------------------------------
// Read-side hooks
// ---------------------------------------------------------------------------

/** The live (unexpired) row of a captain-scoped luxury, or null. */
async function activeLuxury(db: DbOrTx, playerId: string, itemKey: LuxuryItemKey, now: Date) {
  const [row] = await db
    .select()
    .from(playerLuxuries)
    .where(
      and(
        eq(playerLuxuries.playerId, playerId),
        eq(playerLuxuries.itemKey, itemKey),
        or(isNull(playerLuxuries.expiresAt), gt(playerLuxuries.expiresAt, now))
      )
    )
    .limit(1);
  return row ?? null;
}

/** The Stardock a captain's live forged credentials clear, or null. */
export async function forgedCredentialPortId(db: DbOrTx, playerId: string, now: Date = new Date()): Promise<string | null> {
  return (await activeLuxury(db, playerId, "forged_credentials", now))?.portId ?? null;
}

/** Is the captain's whole hold hidden from patrol customs right now? */
export async function hasFullHoldCloak(db: DbOrTx, playerId: string, now: Date = new Date()): Promise<boolean> {
  return (await activeLuxury(db, playerId, "full_hold_cloak", now)) !== null;
}

/** Has the captain bought this season's starbase hull-swap bay? */
export async function hasHullSwapBay(db: DbOrTx, playerId: string): Promise<boolean> {
  return (await activeLuxury(db, playerId, "hull_swap_bay", new Date())) !== null;
}

// ---------------------------------------------------------------------------
// Storefront
// ---------------------------------------------------------------------------

/** Archetypes that sell each vendor's items (black market = the service; Stardock = the Federation capital). */
export interface LuxuryVendorArchetypes {
  blackmarket: string[];
  stardock: string[];
}

export function vendorArchetypesFor(blackmarketArchetypes: string[]): LuxuryVendorArchetypes {
  return { blackmarket: blackmarketArchetypes, stardock: [REGISTRY_ARCHETYPES.federation] };
}

export interface LuxuryOwned {
  active: boolean;
  expiresAt: string | null;
  portId: string | null;
  portName: string | null;
  /** module_slot: the module this hull's second slot carries. */
  module: string | null;
}

export interface LuxuryStoreRow {
  key: LuxuryItemKey;
  name: string;
  price: number;
  vendor: "blackmarket" | "stardock";
  description: string;
  durationHours: number | null;
  minLegendRank: number;
  soldHere: boolean;
  canBuy: boolean;
  /** Why the buy button is off (null = buyable). */
  denial: string | null;
  owned: LuxuryOwned;
}

export interface LuxuryStorefront {
  enabled: boolean;
  legendRank: number;
  items: LuxuryStoreRow[];
  /** Forged-credential targets: every standing Stardock in the galaxy. */
  forgeTargets: Array<{ portId: string; name: string; sectorNumber: number }>;
  /** Module-slot choices: eligible modules fitted on the active hull. */
  moduleChoices: Array<{ key: string; name: string }>;
}

async function sectorArchetypes(db: DbOrTx, player: PlayerRow): Promise<string[]> {
  const rows = await db
    .select({ archetype: ports.archetype })
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  return rows.map((r) => r.archetype);
}

function soldIn(row: LuxuryItemRow, archetypesHere: string[], vendors: LuxuryVendorArchetypes): boolean {
  return archetypesHere.some((a) => vendors[row.vendor].includes(a));
}

const VENDOR_LABEL = { blackmarket: "the black market", stardock: "the Stardock" } as const;

/** Item-specific refusal shared by the storefront and the purchase (one copy of each rule). */
function ownershipDenial(
  key: LuxuryItemKey,
  owned: LuxuryOwned,
  ship: { extraModule: string | null; eligibleFitted: string[] } | null
): string | null {
  switch (key) {
    case "full_hold_cloak":
      return owned.active ? "Your full-hold cloak is already running" : null;
    case "forged_credentials":
      return owned.active ? "You already carry live forged credentials" : null;
    case "hull_swap_bay":
      return owned.active ? "You already own a hull-swap bay this season" : null;
    case "module_slot":
      if (!ship) return "No active hull";
      if (ship.extraModule) return "This hull already has a second module slot";
      if (ship.eligibleFitted.length === 0) return "Fit Cargo Compressors or Shield Booster first — the slot carries a second copy";
      return null;
  }
}

async function ownedState(db: DbOrTx, player: PlayerRow, now: Date, extraModule: string | null): Promise<Record<LuxuryItemKey, LuxuryOwned>> {
  const rows = await db
    .select({ itemKey: playerLuxuries.itemKey, expiresAt: playerLuxuries.expiresAt, portId: playerLuxuries.portId, portName: ports.name })
    .from(playerLuxuries)
    .leftJoin(ports, eq(ports.id, playerLuxuries.portId))
    .where(
      and(eq(playerLuxuries.playerId, player.id), or(isNull(playerLuxuries.expiresAt), gt(playerLuxuries.expiresAt, now)))
    );
  const none: LuxuryOwned = { active: false, expiresAt: null, portId: null, portName: null, module: null };
  const out = Object.fromEntries(LUXURY_ITEM_KEYS.map((k) => [k, { ...none }])) as Record<LuxuryItemKey, LuxuryOwned>;
  for (const r of rows) {
    if (!isLuxuryItemKey(r.itemKey)) continue;
    out[r.itemKey] = {
      active: true,
      expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
      portId: r.portId,
      portName: r.portName ?? null,
      module: null,
    };
  }
  if (extraModule) out.module_slot = { ...none, active: true, module: extraModule };
  return out;
}

function shipSlotState(ship: { upgrades: unknown } | undefined) {
  if (!ship) return null;
  const tech = normalizeTech(ship.upgrades);
  return {
    extraModule: tech.extraModule ?? null,
    eligibleFitted: SECOND_SLOT_MODULES.filter((m) => tech.modules[m]),
  };
}

/** The storefront with every gate server-evaluated for this captain in this sector. */
export async function luxuryStorefront(
  db: Db,
  input: {
    player: PlayerRow;
    catalog: LuxuryCatalog;
    progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">;
    vendors: LuxuryVendorArchetypes;
    now?: Date;
  }
): Promise<LuxuryStorefront> {
  const now = input.now ?? new Date();
  const { player, catalog } = input;
  const [archetypesHere, [ship], stardocks] = await Promise.all([
    sectorArchetypes(db, player),
    db.select().from(ships).where(and(eq(ships.playerId, player.id), eq(ships.active, true))).limit(1),
    db
      .select({ portId: ports.id, name: ports.name, sectorNumber: ports.sectorNumber })
      .from(ports)
      .where(
        and(eq(ports.galaxyId, player.galaxyId), eq(ports.archetype, REGISTRY_ARCHETYPES.federation), eq(ports.destroyed, false))
      ),
  ]);
  const slot = shipSlotState(ship);
  const owned = await ownedState(db, player, now, slot?.extraModule ?? null);
  const items = LUXURY_ITEM_KEYS.map((key): LuxuryStoreRow => {
    const row = catalog.items[key];
    const soldHere = soldIn(row, archetypesHere, input.vendors);
    const denial = !catalog.enabled
      ? "The luxury catalog is closed this season"
      : !soldHere
        ? `Sold at ${VENDOR_LABEL[row.vendor]}`
        : (luxuryLegendDenial(row, player.xp, input.progression) ??
          ownershipDenial(key, owned[key], slot) ??
          (player.credits < row.price ? `Costs ${row.price.toLocaleString()} credits` : null));
    return {
      key,
      name: row.name,
      price: row.price,
      vendor: row.vendor,
      description: row.description,
      durationHours: row.durationHours ?? null,
      minLegendRank: luxuryMinLegend(row),
      soldHere,
      canBuy: denial === null,
      denial,
      owned: owned[key],
    };
  });
  return {
    enabled: catalog.enabled,
    legendRank: legendRankOf(player.xp, input.progression),
    items,
    forgeTargets: stardocks.sort((a, b) => a.sectorNumber - b.sectorNumber),
    moduleChoices: (slot?.eligibleFitted ?? []).map((k) => ({ key: k, name: MODULE_NAMES[k] ?? k })),
  };
}

// ---------------------------------------------------------------------------
// Purchase
// ---------------------------------------------------------------------------

export interface LuxuryPurchase {
  player: PlayerRow;
  key: LuxuryItemKey;
  cost: number;
  expiresAt: Date | null;
  portId: string | null;
  module: string | null;
}

export async function buyLuxury(
  db: Db,
  input: {
    playerId: string;
    key: string;
    /** forged_credentials: the Stardock the papers clear. */
    portId?: string | undefined;
    /** module_slot: which fitted module the slot doubles (default: the first eligible fitted one). */
    moduleKey?: string | undefined;
    catalog: LuxuryCatalog;
    progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">;
    vendors: LuxuryVendorArchetypes;
    now?: Date;
  }
): Promise<LuxuryPurchase> {
  const now = input.now ?? new Date();
  if (!isLuxuryItemKey(input.key)) throw new LuxuryError("UNKNOWN_ITEM", `Unknown luxury item: ${input.key}`);
  const key = input.key;
  const row = input.catalog.items[key];
  if (!input.catalog.enabled) throw new LuxuryError("CATALOG_CLOSED", "The luxury catalog is closed this season");
  // Docking gate + arrest flow (factions §4/§14) — a Stardock item faces the
  // capital's gate like any service (forged papers included).
  await assertDockedForMutation(db, { playerId: input.playerId, now });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new LuxuryError("NOT_IN_GALAXY", "Not in an active season");
    if (!soldIn(row, await sectorArchetypes(tx, player), input.vendors)) {
      throw new LuxuryError("NOT_SOLD_HERE", `${row.name} is sold at ${VENDOR_LABEL[row.vendor]}`);
    }
    const legend = luxuryLegendDenial(row, player.xp, input.progression);
    if (legend) throw new LuxuryError("LEGEND_GATE", legend);

    const [ship] =
      key === "module_slot"
        ? await tx.select().from(ships).where(and(eq(ships.playerId, player.id), eq(ships.active, true))).for("update")
        : [undefined];
    const slot = shipSlotState(ship);
    const owned = await ownedState(tx, player, now, slot?.extraModule ?? null);
    const refused = ownershipDenial(key, owned[key], key === "module_slot" ? slot : null);
    if (refused) {
      const code =
        key === "module_slot" && !ship
          ? "NO_ACTIVE_SHIP"
          : key === "module_slot" && !slot?.extraModule
            ? "NEEDS_MODULE" // nothing to double yet — not a duplicate purchase
            : "ALREADY_OWNED";
      throw new LuxuryError(code, refused);
    }

    let portId: string | null = null;
    let module: string | null = null;
    if (key === "forged_credentials") {
      if (!input.portId) throw new LuxuryError("BAD_TARGET", "Choose the Stardock your papers will clear");
      const [target] = await tx
        .select({ id: ports.id, archetype: ports.archetype })
        .from(ports)
        .where(and(eq(ports.id, input.portId), eq(ports.galaxyId, player.galaxyId), eq(ports.destroyed, false)));
      if (!target || target.archetype !== REGISTRY_ARCHETYPES.federation) {
        throw new LuxuryError("BAD_TARGET", "Forged credentials name a standing Stardock in this galaxy");
      }
      portId = target.id;
    }
    if (key === "module_slot") {
      module = input.moduleKey ?? slot!.eligibleFitted[0]!;
      if (!isSecondSlotModule(module) || !slot!.eligibleFitted.includes(module)) {
        throw new LuxuryError("BAD_TARGET", "The second slot carries a fitted Cargo Compressors or Shield Booster");
      }
    }

    if (player.credits < row.price) {
      throw new LuxuryError("INSUFFICIENT_CREDITS", `Costs ${row.price.toLocaleString()} credits; you have ${player.credits.toLocaleString()}`);
    }
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - row.price })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "luxury_purchase", amount: row.price, now });

    let expiresAt: Date | null = null;
    if (key === "module_slot") {
      const tech = normalizeTech(ship!.upgrades);
      await tx.update(ships).set({ upgrades: { ...tech, extraModule: module } }).where(eq(ships.id, ship!.id));
    } else {
      expiresAt = key === "hull_swap_bay" ? null : luxuryExpiry(row, now);
      await tx.insert(playerLuxuries).values({
        galaxyId: player.galaxyId,
        playerId: player.id,
        itemKey: key,
        price: row.price,
        portId,
        expiresAt,
        createdAt: now,
      });
    }
    return { player: updated!, key, cost: row.price, expiresAt, portId, module };
  });
}
