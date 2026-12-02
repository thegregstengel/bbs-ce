/**
 * Ship repository — shipyard, garage, upgrades, drives, rename, port repair.
 * Port of v1 ship/* callables (2026-07-08 scout). BBS2 model difference:
 * ships have no independent position — the player row is the location, so a
 * "storage point" is any sector holding a hull-selling port.
 *
 * Deferred to their modules: destruction/respawn (combat + destruction.ts —
 * hull spec), cloak devices (items/blackmarket), reputation-adjusted pricing
 * (factions — multiplier 1.0 today), tier-5 ability wiring (combat).
 */
import { and, eq, inArray } from "drizzle-orm";
import { outboxEvents, planets, players, ports, shipCargo, ships, type Db } from "@bbs/db";
import {
  factionServiceMultiplier,
  hullStockedAt,
  portFactionOf,
  shipyardFactionLabel,
  ENTITY_NAME_BOUNDS,
  canPurchaseShip,
  driveCostsThrough,
  driveStepCost,
  hullTierBlockReason,
  hullTierGate,
  hullTierGateLabel,
  quoteHullSwap,
  effectiveHoldsOf,
  maxStatsFor,
  epicFamilyOf,
  nextUpgrade,
  normalizeTech,
  repairCost,
  upgradeCostsThrough,
  upgradeLadder,
  tradeInValue,
  transferCargo,
  type HullSwapQuote,
  validateHandle,
  type FactionConfig,
  type ShipCatalog,
  type ShipClassRow,
  type ShipTech,
  type UpgradeStat,
} from "@bbs/domain";
import { factionSideOf, levelForXp } from "@bbs/domain";
import type { ShipDetail } from "@bbs/contracts";
import type { PlayerRow } from "./players.js";
import { getFactionConfig, getHullEconomyConfig, getProgressionConfig, getTurnCosts } from "./config.js";
import { breakCloak } from "./items.js";
import { POD_BLOCKS_HULL_MESSAGE, podChoiceOutstanding } from "./destruction.js";
import { spendTurns } from "./turns.js";
import { assertDockedForMutation, assertDockedForQuery } from "./docking.js";
import { recordCreditFlow } from "@bbs/jobs";
import { holdsRouteValues } from "./firstHour.js";
import { hasHullSwapBay } from "./luxury.js";

// One-copy re-export: ship tech normalization + effective-stat math live in
// @bbs/domain (packages/jobs shares them); existing imports keep working.
export { maxStatsFor, normalizeTech, type ShipTech };

/** Catalog rows use capitalized faction names; alignment decides membership (±500). */
function playerFactionName(alignment: number, config?: FactionConfig): string | null {
  const side = factionSideOf(alignment, config);
  return side === "federation" ? "Federation" : side === "pirate" ? "Pirate" : null;
}

/**
 * §4 service discount (the #1065 headline fix): the best own-faction
 * multiplier among the given service ports. Applied to repairs, hull
 * purchases, upgrades, drives, and restock — ONE helper, no scattering.
 */
function serviceMultiplierFor(player: PlayerRow, archetypes: string[], config: FactionConfig): number {
  if (archetypes.length === 0) return 1;
  return Math.min(...archetypes.map((a) => factionServiceMultiplier(player.alignment, portFactionOf(a), config)));
}

export type ShipRow = typeof ships.$inferSelect;

export class ShipError extends Error {
  constructor(
    public readonly code:
      | "NO_SHIPYARD"
      | "UNKNOWN_CLASS"
      | "NOT_SOLD_HERE"
      | "PURCHASE_GATE"
      | "INSUFFICIENT_CREDITS"
      | "NO_SUCH_SHIP"
      | "SHIP_ACTIVE"
      | "LAST_SHIP"
      | "MAXED"
      | "ALREADY_INSTALLED"
      | "DRIVE_GATE"
      | "NO_REPAIR"
      | "POD_PENDING"
      | "CARGO_WONT_FIT"
      | "BAD_NAME",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * A drifting escape pod holds no hull (hull spec §6). Every path that would
 * hand the player an ACTIVE ship — switching from the garage, buying a new
 * one — refuses until the pod is cashed, because holding both turned
 * `combat.choosePodDestination` into a free, turn-less teleport: die at a
 * shipyard, switch to a reserve hull, then cash the pod to relocate at full
 * strength to Sector 0 or your starbase for nothing. It also broke the
 * `ships_one_active` index (see destruction.podChoiceOutstanding).
 */
function assertPodResolved(player: PlayerRow): void {
  if (podChoiceOutstanding(player)) throw new ShipError("POD_PENDING", POD_BLOCKS_HULL_MESSAGE);
}

function classOf(catalog: ShipCatalog, key: string): ShipClassRow {
  const row = catalog.classes.find((c) => c.key === key);
  if (!row) throw new ShipError("UNKNOWN_CLASS", `Unknown ship class: ${key}`);
  return row;
}

/** Wire shape for a ship row: raw stats + tech + server-computed effective maxima. */
export function toShipDetail(ship: ShipRow, catalog: ShipCatalog): ShipDetail {
  const tech = normalizeTech(ship.upgrades);
  const shipClass = catalog.classes.find((c) => c.key === ship.classKey);
  return {
    id: ship.id,
    classKey: ship.classKey,
    // Catalog display name + tier (v2.0.3) — clients never map classKey themselves.
    className: shipClass?.name ?? ship.classKey,
    tier: shipClass?.tier ?? 1,
    name: ship.name,
    active: ship.active,
    holds: ship.holds,
    shields: ship.shields,
    fighters: ship.fighters,
    torps: ship.torps,
    hull: ship.hull,
    tech,
    maxStats: shipClass
      ? maxStatsFor(shipClass, tech)
      : { holds: ship.holds, shields: ship.shields, fighters: ship.fighters, torps: ship.torps, hull: ship.hull },
    // v2.0.4 hangar economics: the sellShip quote + what was actually paid
    // (null on rows predating the purchase_price column → "Paid —").
    tradeInValue: shipClass ? tradeInValue(shipClass, catalog.resaleRate) : 0,
    purchasePrice: ship.purchasePrice,
  };
}

/** A hull-selling port in the player's sector (v1 "at a starport"), or null. */
async function shipyardAt(tx: Tx | Db, player: PlayerRow, catalog: ShipCatalog) {
  const rows = await tx
    .select()
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  return rows.find((p) => p.archetype in catalog.soldAt) ?? null;
}

/**
 * A Starbase in the player's sector that they may store ships at — their own,
 * or one held by a member of their corp (gap #34).
 *
 * v1's `switchActiveShipV1` (#899) called a starport OR such a Starbase a
 * "STORAGE POINT"; the v2 port kept only the starport half, so the Hangar
 * panel PlanetLandingScreen already renders inside the Starbase section threw
 * `NO_SHIPYARD` on every tap. Its own header comment claimed the Starbase
 * path worked.
 *
 * Locality matches the corp ship pool's `requirePoolAccess`
 * (`repos/starbase.ts`) exactly — corp membership derived from the CURRENT
 * owner (no denorm), same sector — rather than the fleet-cargo rule, which is
 * galaxy-wide because loot has to land somewhere without the leader present.
 * A ship swap is something you do standing there, so it is sector-scoped.
 */
async function storageStarbaseAt(tx: Tx | Db, player: PlayerRow) {
  const rows = await tx
    .select({ id: planets.id, name: planets.name, ownerPlayerId: planets.ownerPlayerId, ownerCorpId: players.corpId })
    .from(planets)
    .leftJoin(players, eq(players.id, planets.ownerPlayerId))
    .where(
      and(
        eq(planets.galaxyId, player.galaxyId),
        eq(planets.sectorNumber, player.sectorNumber),
        eq(planets.isStarbase, true)
      )
    );
  return (
    rows.find(
      (p) => p.ownerPlayerId === player.id || (player.corpId !== null && p.ownerCorpId === player.corpId)
    ) ?? null
  );
}

/**
 * The v1 #899 storage-point gate: a shipyard port OR a Starbase you (or your
 * corp) hold, in this sector. Used ONLY by `switchShip` — buying, selling,
 * upgrading and drives still need a real shipyard, because a Starbase has no
 * hull stock, no trade-in desk and no fitting bay.
 */
async function requireStoragePoint(tx: Tx | Db, player: PlayerRow, catalog: ShipCatalog): Promise<void> {
  if (await shipyardAt(tx, player, catalog)) return;
  if (await storageStarbaseAt(tx, player)) return;
  throw new ShipError("NO_SHIPYARD", "You can only switch ships at a Starport or one of your Starbases");
}

async function requireShipyard(tx: Tx | Db, player: PlayerRow, catalog: ShipCatalog) {
  const port = await shipyardAt(tx, player, catalog);
  if (!port) throw new ShipError("NO_SHIPYARD", "No shipyard in this sector");
  // soldAt entry: a whole faction (v1 shape) or explicit hull lines (the
  // Merchant Exchange stocks trading+balanced of BOTH factions).
  return { port, stocked: catalog.soldAt[port.archetype]! };
}

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new ShipError("NO_SUCH_SHIP", "You are not in an active season");
  return row;
}

export async function listShips(db: Db, playerId: string): Promise<ShipRow[]> {
  return db.select().from(ships).where(eq(ships.playerId, playerId));
}

/**
 * Epic hull rows for the catalog browser: always at the BOTTOM, teased as
 * "???" silhouettes until REVEALED. Reveal rule (2026-07-15): a hull shows
 * its true name + stats once ANYONE in the galaxy has been commissioned it
 * (holding one implies revealed — the grant creates the ship row this
 * query reads). Until then the row is a redacted tease.
 */
async function epicCatalogRows(db: Db | Tx, player: PlayerRow, catalog: ShipCatalog) {
  // One row per epic — the commission (T5) row; ascended T6/T7 rows (#383)
  // are the same hull grown, not separate chase content.
  const allEpics = catalog.classes.filter((c) => c.epic);
  const epicClasses = allEpics.filter((c) => c.epicFamily === undefined);
  if (epicClasses.length === 0) return [];
  const commissioned = await db
    .select({ classKey: ships.classKey })
    .from(ships)
    .innerJoin(players, eq(players.id, ships.playerId))
    .where(and(eq(players.galaxyId, player.galaxyId), inArray(ships.classKey, allEpics.map((c) => c.key))));
  // Revealed by family: an ascended hull still reveals its epic.
  const revealedKeys = new Set(
    commissioned.map((r) => {
      const cls = allEpics.find((c) => c.key === r.classKey);
      return cls ? epicFamilyOf(cls) : r.classKey;
    })
  );
  return epicClasses.map((c, i) => {
    const revealed = revealedKeys.has(c.key);
    return {
      ...(revealed
        ? c
        : {
            // Silhouette: the key is obfuscated too — the tease leaks nothing.
            ...c,
            key: `epic_silhouette_${i + 1}`,
            name: "???",
            baseStats: { holds: 0, shields: 0, fighters: 0, torps: 0, hull: 1 },
            upgradeCaps: { holds: 0, shields: 0, fighters: 0, torps: 0, hull: 0 },
            escape: 0,
            specialAbility: null,
          }),
      cost: 0,
      canPurchase: false,
      denial: "Commissioned for the impossible — earned, never sold",
      epic: true,
      revealed,
    };
  });
}

/**
 * Next install/upgrade step for each drive on a ship, BASE cost (before the §4
 * service discount); null once installed-and-maxed. ONE copy of the drive
 * price ladder: installDrive charges from it and the shipyard quote shows it.
 */
function nextDriveSteps(tech: ReturnType<typeof normalizeTech>, d: ShipCatalog["drives"]) {
  const step = (drive: "warp" | "starnav", installed: boolean, level: number, maxLevel: number) =>
    !installed
      ? { level: 1, cost: driveStepCost(d, drive, 1) }
      : level >= maxLevel
        ? null
        : { level: level + 1, cost: driveStepCost(d, drive, level + 1) };
  const warp = step("warp", tech.warpDrive.installed, tech.warpDrive.level, d.warp.maxLevel);
  const tesseract = tech.tesseract.installed ? null : { level: 1, cost: driveStepCost(d, "tesseract", 1) };
  const starnav = step("starnav", tech.starNav.installed, tech.starNav.level, d.starnav.maxLevel);
  return { warp, tesseract, starnav };
}

/**
 * Stat-upgrade ladders for the active ship (v2.0.7): the domain upgradeLadder
 * per stat, current tier included, costs carrying the §4 service discount —
 * exactly what upgradeShipStat would charge for each rung.
 */
function upgradeLaddersFor(ship: ShipRow | undefined, catalog: ShipCatalog, serviceMultiplier: number) {
  const shipClass = ship ? catalog.classes.find((c) => c.key === ship.classKey) : undefined;
  const tech = normalizeTech(ship?.upgrades);
  const tierOf = { holds: tech.holdTier, shields: tech.shieldTier, fighters: tech.fighterTier, torps: tech.torpTier } as const;
  const ladder = (stat: UpgradeStat) => ({
    tier: tierOf[stat],
    // Zero-gain rungs are filtered OUT, not just refused at purchase. A hull
    // with a 0 base for this stat (starter_scout fighters/torps) produced a
    // full five-rung ladder at real prices and `gain: 0` — the shipyard was
    // advertising a trap. The mutation rejects it too; this stops it being
    // drawn at all.
    tiers: shipClass
      ? upgradeLadder(shipClass, stat)
          .filter((t) => t.gain > 0)
          .map((t) => ({ tier: t.tier, gain: t.gain, cost: Math.round(t.cost * serviceMultiplier) }))
      : [],
  });
  return { holds: ladder("holds"), shields: ladder("shields"), fighters: ladder("fighters"), torps: ladder("torps") };
}

/** Hulls on offer at the player's current shipyard, with purchase gates evaluated. */
export async function shipyardCatalog(
  db: Db,
  player: PlayerRow,
  catalog: ShipCatalog,
  volumes: Record<string, number> = {}
) {
  const { port, stocked } = await requireShipyard(db, player, catalog);
  // Capital docking gate (§4 — query flavor: alignment only).
  await assertDockedForQuery(db, player, [port]);
  const [factions, progression, hullEconomy] = await Promise.all([
    getFactionConfig(db, player.galaxyId),
    getProgressionConfig(db, player.galaxyId),
    getHullEconomyConfig(db, player.galaxyId),
  ]);
  const serviceMultiplier = serviceMultiplierFor(player, [port.archetype], factions);
  const current = await activeHullForSwap(db, player.id, catalog, volumes);
  const activeShip = current?.ship;
  const forSale = catalog.classes
    .filter((c) => c.cost > 0 && hullStockedAt(stocked, c))
    .map((c) => {
          const catalogGate = canPurchaseShip(c, { xp: player.xp, faction: playerFactionName(player.alignment, factions) }, true);
          // W3 #379: the tier gate ship.buy enforces (level, or Legend for T7)
          // — its reason wins over the bare "Requires N XP" so a locked T6/T7
          // reads "Requires level 85" / "Requires Legend 5".
          const tierBlock = hullTierBlockReason(progression, player.xp, c.tier);
          const tierGate = hullTierGate(progression, c.tier);
          const gate = catalogGate.ok && tierBlock ? { ok: false as const, message: tierBlock } : catalogGate;
          const sticker = Math.round(c.cost * serviceMultiplier);
          // #349/#350: the net price for BOTH toggle positions, before purchase —
          // exactly what buyShip will charge (one quoteHullSwap).
          const quote = (keepOldHull: boolean) =>
            quoteHullSwap({
              catalog,
              newClass: c,
              sticker,
              serviceMultiplier,
              old: current?.old ?? null,
              cargoVolume: current?.cargoVolume ?? 0,
              keepOldHull,
              // #396 (next season): rung refund on trade-in — 0 on unpinned galaxies.
              rungRefundRate: hullEconomy.tradeInRungRefundRate ?? 0,
            });
          return {
            ...c,
            // Own-faction loyalty discount is already in the sticker price.
            cost: sticker,
            canPurchase: gate.ok,
            denial: gate.ok ? null : catalogGate.ok || catalogGate.reason === "XP_GATE" ? (tierBlock ?? gate.message) : gate.message,
            // W3 #379: what unlocks this tier, for the lock line ("Level 85" /
            // "Legend 5"). Additive — older clients ignore it.
            unlock: { kind: tierGate.kind, value: tierGate.kind === "legend" ? tierGate.rank : tierGate.level, label: hullTierGateLabel(tierGate) },
            swap: { tradeIn: quote(false), keep: quote(true) },
          };
        });
  // #353: "+N holds ≈ +X credits/turn on your route" — the new hull's
  // capacity is the swap quote's (one copy), priced through the route planner.
  const routeValues = await holdsRouteValues(db, player, new Map(forSale.map((h) => [h.key, h.swap.tradeIn.cargo.capacity])));
  return {
    port: { id: port.id, name: port.name, archetype: port.archetype, faction: shipyardFactionLabel(stocked) },
    hulls: [
      ...forSale.map((h) => ({ ...h, routeValue: routeValues?.get(h.key) ?? null })),
      // Epic hulls close the list — the chase content teaser.
      ...(await epicCatalogRows(db, player, catalog)),
    ],
    // Drive catalog on the wire (v2.0.4, one-copy guardrail): clients derive
    // the warp/tesseract/StarNav cards from this — no mirrored constants.
    drives: catalog.drives,
    // Next drive step for the ACTIVE ship, §4 service discount included —
    // exactly what installDrive would charge (the display source; `drives`
    // above stays undiscounted config).
    drivePrices: (() => {
      const steps = nextDriveSteps(normalizeTech(activeShip?.upgrades), catalog.drives);
      const priced = (s: { level: number; cost: number } | null) =>
        s ? { level: s.level, cost: Math.round(s.cost * serviceMultiplier) } : null;
      return { warp: priced(steps.warp), tesseract: priced(steps.tesseract), starnav: priced(steps.starnav) };
    })(),
    // #587 — remaining drive steps through max, discount included + cumulative.
    driveLadders: (() => {
      const tech = normalizeTech(activeShip?.upgrades);
      const d = catalog.drives;
      const ladder = (drive: "warp" | "starnav" | "tesseract", fromLevel: number, maxLevel: number) => {
        const jump = driveCostsThrough(d, drive, fromLevel, maxLevel);
        let cumulative = 0;
        return jump.steps.map((s) => {
          const cost = Math.round(s.cost * serviceMultiplier);
          cumulative += cost;
          return { level: s.level, cost, cumulativeCost: cumulative };
        });
      };
      return {
        warp: ladder("warp", tech.warpDrive.installed ? tech.warpDrive.level : 0, d.warp.maxLevel),
        tesseract: tech.tesseract.installed ? [] : ladder("tesseract", 0, 1),
        starnav: ladder("starnav", tech.starNav.installed ? tech.starNav.level : 0, d.starnav.maxLevel),
      };
    })(),
    // Upgrade ladders for the ACTIVE ship (v2.0.7): the capacity cards render
    // these instead of client-side stubs.
    upgrades: upgradeLaddersFor(activeShip, catalog, serviceMultiplier),
    // Rename fee (flat — renameShip charges the catalog value, no discount).
    renameCost: catalog.renameCost,
    // Restock unit prices, discount included, for pre-purchase display.
    // (restockShip discounts the TOTAL; per-unit rounding can differ by a
    // credit or two on large orders — the mutation stays the authority.)
    restock: {
      perFighter: Math.round(catalog.restock.perFighter * serviceMultiplier),
      perTorp: Math.round(catalog.restock.perTorp * serviceMultiplier),
    },
  };
}

/**
 * The active hull as a hull-swap input: its class + tech (drives) and the
 * volume of cargo aboard. Null when the player has no active ship.
 */
async function activeHullForSwap(db: Tx | Db, playerId: string, catalog: ShipCatalog, volumes: Record<string, number>) {
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)))
    .limit(1);
  if (!ship) return null;
  const lots = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
  const cargoVolume = lots.reduce((sum, l) => sum + l.units * (volumes[l.commodity] ?? 1), 0);
  return {
    ship,
    lots,
    cargoVolume,
    old: { shipClass: catalog.classes.find((c) => c.key === ship.classKey) ?? null, tech: normalizeTech(ship.upgrades) },
  };
}

/** Set (level) or strip (null) one drive on a tech block — the swap's only tech write. */
function withDrive(tech: ShipTech, drive: "warp" | "tesseract" | "starnav", level: number | null): ShipTech {
  if (drive === "warp") return { ...tech, warpDrive: level === null ? { installed: false, level: 0 } : { installed: true, level } };
  if (drive === "tesseract") return { ...tech, tesseract: { installed: level !== null } };
  return { ...tech, starNav: level === null ? { installed: false, level: 0 } : { installed: true, level } };
}

/**
 * Buy a hull (#349 trade-in + #350 drive refit). With `keepOldHull` ABSENT
 * (pre-#349 clients) this is the legacy purchase, unchanged. With
 * `keepOldHull: false` the old hull is TRADED IN against the price unless — or it is kept anyway when worth
 * nothing / carrying a drive the new hull can't mount (see quoteHullSwap).
 * Mountable drives move to the new hull for the refit fee. Cargo moves whole;
 * when it can't fit, a kept hull keeps the overflow aboard and a traded-in
 * hull blocks the sale (nothing is ever squeezed out any more). Tech modules
 * and stat tiers stay with the old hull (sellShip parity: trade-in values
 * the hull alone) — except on seasons with the #396 rule pinned, where a
 * traded-in hull's stat rungs refund `tradeInRungRefundRate` of their catalog
 * price (quoteHullSwap; the no-flag legacy path never refunds). Fleet membership is per player, so the new hull simply
 * flies in the fleet; the active hull is never a pooled ship.
 */
export async function buyShip(
  db: Db,
  input: {
    playerId: string;
    classKey: string;
    name?: string;
    keepOldHull?: boolean;
    catalog: ShipCatalog;
    volumes: Record<string, number>;
  }
): Promise<{ ship: ShipRow; player: PlayerRow; cargoLostUnits: number; swap: HullSwapQuote | null }> {
  const { catalog } = input;
  // Docking gate + arrest flow (factions §4/§14) — its own tx, BEFORE the sale.
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    assertPodResolved(player);
    const { port, stocked } = await requireShipyard(tx, player, catalog);
    const shipClass = classOf(catalog, input.classKey);
    if (shipClass.cost <= 0 || !hullStockedAt(stocked, shipClass)) {
      throw new ShipError("NOT_SOLD_HERE", "This shipyard does not stock that hull");
    }
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    // T3+ faction hulls demand allegiance (±500) — server-side, spec §6.
    const gate = canPurchaseShip(shipClass, { xp: player.xp, faction: playerFactionName(player.alignment, factions) }, true);
    if (!gate.ok) throw new ShipError("PURCHASE_GATE", gate.message);
    // §4 service discount on hull purchases (and the refit) at own-faction yards.
    const serviceMultiplier = serviceMultiplierFor(player, [port.archetype], factions);
    const cost = Math.round(shipClass.cost * serviceMultiplier);

    const current = await activeHullForSwap(tx, player.id, catalog, input.volumes);
    const hullEconomy = await getHullEconomyConfig(tx as never, player.galaxyId);
    // Play-compat: a client that sends NO keepOldHull (pre-#349, e.g. the
    // 2.6.0 Play build) gets the legacy purchase exactly — old hull parked in
    // the garage with its drives, full price, cargo squeezed to fit. Trade-in
    // and drive refit apply only when the flag is sent (false = trade in).
    const legacy = input.keepOldHull === undefined;
    const quoted = quoteHullSwap({
      catalog,
      newClass: shipClass,
      sticker: cost,
      serviceMultiplier,
      old: current?.old ?? null,
      cargoVolume: current?.cargoVolume ?? 0,
      keepOldHull: input.keepOldHull ?? true,
      rungRefundRate: hullEconomy.tradeInRungRefundRate ?? 0,
    });
    const swap: HullSwapQuote = legacy
      ? {
          ...quoted,
          refitFee: 0,
          rungRefund: 0,
          netCost: cost,
          drives: quoted.drives.map((d) => ({ ...d, transfers: false, fee: 0 })),
          blocked: null,
        }
      : quoted;
    if (swap.blocked) throw new ShipError("CARGO_WONT_FIT", swap.blocked);
    if (player.credits < swap.netCost) {
      throw new ShipError(
        "INSUFFICIENT_CREDITS",
        swap.netCost !== cost
          ? `Costs ${swap.netCost} credits after trade-in and refit; you have ${player.credits}`
          : `Costs ${cost} credits; you have ${player.credits}`
      );
    }

    // Drives that move ride the new hull's tech and come OFF the old hull.
    let newTech: ShipTech | null = null;
    let oldTech = current?.old.tech ?? null;
    for (const d of swap.drives) {
      if (!d.transfers) continue;
      newTech = withDrive(newTech ?? normalizeTech({}), d.drive, d.level);
      if (oldTech) oldTech = withDrive(oldTech, d.drive, null);
    }

    let movedLots: Array<{ commodity: string; units: number; contraband: boolean; avgCost: number }> = [];
    let cargoLostUnits = 0;
    if (current) {
      const { ship: oldShip, lots } = current;
      // Cost basis survives the hull swap. Everything fits (else a traded-in
      // hull was blocked above), or a KEPT hull keeps the overflow aboard.
      const transfer = transferCargo(
        lots.map((l) => ({
          commodity: `${l.commodity}|${l.contraband}`,
          units: l.units,
          volumePerUnit: input.volumes[l.commodity] ?? 1,
        })),
        swap.cargo.capacity
      );
      // Legacy path only: the pre-#349 proportional squeeze destroys overflow.
      if (legacy) cargoLostUnits = transfer.lostUnits;
      const movedByKey = new Map(transfer.kept.map((k) => [k.commodity, k.units]));
      const moved = (l: (typeof lots)[number]) => movedByKey.get(`${l.commodity}|${l.contraband}`) ?? 0;
      movedLots = lots
        .map((l) => ({ commodity: l.commodity, units: moved(l), contraband: l.contraband, avgCost: l.avgCost }))
        .filter((l) => l.units > 0);
      await tx.delete(shipCargo).where(eq(shipCargo.shipId, oldShip.id));
      if (swap.oldHullKept) {
        const overflow = lots.map((l) => ({ ...l, units: l.units - moved(l) })).filter((l) => l.units > 0);
        if (overflow.length > 0 && !legacy) await tx.insert(shipCargo).values(overflow);
        // Old hull to the garage (v1 #897), minus the drives that moved.
        await tx
          .update(ships)
          .set({ active: false, ...(newTech && oldTech ? { upgrades: oldTech } : {}) })
          .where(eq(ships.id, oldShip.id));
      } else {
        // Traded in: the yard takes the hull (its limpets cascade with it).
        await tx.delete(ships).where(eq(ships.id, oldShip.id));
      }
    }

    const [ship] = await tx
      .insert(ships)
      .values({
        playerId: player.id,
        classKey: shipClass.key,
        name: (input.name ?? shipClass.name).trim() || shipClass.name,
        active: true,
        ...shipClass.baseStats,
        upgrades: newTech ?? {},
        // What THIS sale charged for the hull (discount included, before
        // trade-in/refit) — hangar "Paid" display.
        purchasePrice: cost,
      })
      .returning();
    if (movedLots.length > 0) {
      await tx.insert(shipCargo).values(movedLots.map((l) => ({ shipId: ship!.id, ...l })));
    }

    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - swap.netCost })
      .where(eq(players.id, player.id))
      .returning();
    // Gross flows, each in its own #332 category: the sticker is burned, the
    // trade-in minted (sellShip's faucet), the refit burned.
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_purchase", amount: cost });
    if (swap.tradeInCredit > 0) {
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_trade_in", amount: swap.tradeInCredit });
    }
    if (swap.refitFee > 0) {
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_refit", amount: swap.refitFee });
    }
    // #396: the old hull's rungs refund on trade-in — minted like the hull's
    // own trade-in credit (the yard buys them back), in their own category.
    if (swap.rungRefund > 0) {
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_rung_refund", amount: swap.rungRefund });
    }

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "ShipPurchased",
      payload: {
        classKey: shipClass.key,
        cost,
        cargoLostUnits,
        tradeInCredit: swap.tradeInCredit,
        refitFee: swap.refitFee,
        ...(swap.rungRefund > 0 ? { rungRefund: swap.rungRefund } : {}),
        netCost: swap.netCost,
        oldHullKept: swap.oldHullKept,
        ...(current && !swap.oldHullKept ? { tradedInClassKey: current.ship.classKey } : {}),
      },
    });
    // PUBLIC commissioning story (v2.0.4): tier 3+ hulls are capital-class
    // news — playerId null rides the public feed lane (feed.ts).
    if (shipClass.tier >= 3) {
      await tx.insert(outboxEvents).values({
        galaxyId: player.galaxyId,
        playerId: null,
        eventType: "ShipCommissioned",
        payload: {
          handle: player.handle,
          shipName: shipClass.name,
          classKey: shipClass.key,
          tier: shipClass.tier,
          sectorNumber: player.sectorNumber,
        },
      });
    }
    return { ship: ship!, player: updated!, cargoLostUnits, swap: legacy ? null : swap };
  });
}

/** Trade in an INACTIVE stored ship at a Federation shipyard (v1 sellShipV1). */
export async function sellShip(
  db: Db,
  input: { playerId: string; shipId: string; catalog: ShipCatalog }
): Promise<{ creditsReceived: number; player: PlayerRow }> {
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const { stocked } = await requireShipyard(tx, player, input.catalog);
    if (shipyardFactionLabel(stocked) !== "Federation") {
      throw new ShipError("NO_SHIPYARD", "Ships can only be traded in at Federation shipyards");
    }

    const owned = await tx.select().from(ships).where(eq(ships.playerId, player.id));
    const ship = owned.find((s) => s.id === input.shipId);
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No such ship");
    if (ship.active) throw new ShipError("SHIP_ACTIVE", "Switch ships before selling your active one");
    if (owned.length <= 1) throw new ShipError("LAST_SHIP", "You cannot sell your only ship");

    const creditsReceived = tradeInValue(classOf(input.catalog, ship.classKey), input.catalog.resaleRate);
    await tx.delete(ships).where(eq(ships.id, ship.id)); // cargo rows cascade
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits + creditsReceived })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_trade_in", amount: creditsReceived });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "ShipSold",
      payload: { classKey: ship.classKey, creditsReceived },
    });
    return { creditsReceived, player: updated! };
  });
}

/** Swap the active hull at a storage point (free — v1 switchActiveShipV1/#899). */
export async function switchShip(
  db: Db,
  input: {
    playerId: string;
    shipId: string;
    catalog: ShipCatalog;
    /**
     * #380 hull-swap bay: carry the active hull's cargo across. Honoured only
     * at a starbase the captain OWNS with the bay bought; refused otherwise.
     */
    moveCargo?: boolean;
    /** Commodity volumes (contraband at its real volume) for the bay's fit check. */
    volumes?: Record<string, number>;
  }
): Promise<{ ship: ShipRow; cargoMovedUnits?: number }> {
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    assertPodResolved(player);
    // Storage point, not shipyard (gap #34) — see requireStoragePoint.
    await requireStoragePoint(tx, player, input.catalog);
    if (input.moveCargo) {
      const starbase = await storageStarbaseAt(tx, player);
      if (!starbase || starbase.ownerPlayerId !== player.id) {
        throw new ShipError("NO_SHIPYARD", "Cargo moves between hulls only in the hull-swap bay of a starbase you own");
      }
      if (!(await hasHullSwapBay(tx, player.id))) {
        throw new ShipError("NO_SHIPYARD", "You have no hull-swap bay — the Stardock sells one");
      }
    }
    const [target] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.id, input.shipId), eq(ships.playerId, player.id)))
      .limit(1);
    if (!target) throw new ShipError("NO_SUCH_SHIP", "No such ship");
    if (target.active) return { ship: target };

    const [previous] = await tx
      .update(ships)
      .set({ active: false })
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .returning();
    const [ship] = await tx.update(ships).set({ active: true }).where(eq(ships.id, target.id)).returning();
    if (!input.moveCargo || !previous) return { ship: ship! };
    const cargoMovedUnits = await bayMoveCargo(tx, previous, ship!, input.catalog, input.volumes ?? {});
    return { ship: ship!, cargoMovedUnits };
  });
}

/**
 * The hull-swap bay's cranes (#380): move the old hull's lots onto the new
 * one, merged into any lots already aboard (cost basis weighted). Whatever
 * the new hull's FREE space can't take stays aboard the old hull — the same
 * proportional fit as a hull purchase, but nothing is ever destroyed.
 */
async function bayMoveCargo(
  tx: Tx,
  from: ShipRow,
  to: ShipRow,
  catalog: ShipCatalog,
  volumes: Record<string, number>
): Promise<number> {
  const [fromLots, toLots] = await Promise.all([
    tx.select().from(shipCargo).where(eq(shipCargo.shipId, from.id)).for("update"),
    tx.select().from(shipCargo).where(eq(shipCargo.shipId, to.id)).for("update"),
  ]);
  const live = fromLots.filter((l) => l.units > 0);
  if (live.length === 0) return 0;
  const toClass = catalog.classes.find((c) => c.key === to.classKey);
  const used = toLots.reduce((s, l) => s + l.units * (volumes[l.commodity] ?? 1), 0);
  const free = Math.max(0, effectiveHoldsOf(toClass, to) - used);
  const keyOf = (l: { commodity: string; contraband: boolean }) => `${l.commodity}|${l.contraband}`;
  const transfer = transferCargo(
    live.map((l) => ({ commodity: keyOf(l), units: l.units, volumePerUnit: volumes[l.commodity] ?? 1 })),
    free
  );
  const movedByKey = new Map(transfer.kept.map((k) => [k.commodity, k.units]));
  let movedTotal = 0;
  for (const lot of live) {
    const moved = movedByKey.get(keyOf(lot)) ?? 0;
    if (moved <= 0) continue;
    movedTotal += moved;
    const lotWhere = (shipId: string) =>
      and(eq(shipCargo.shipId, shipId), eq(shipCargo.commodity, lot.commodity), eq(shipCargo.contraband, lot.contraband));
    if (moved >= lot.units) await tx.delete(shipCargo).where(lotWhere(from.id));
    else await tx.update(shipCargo).set({ units: lot.units - moved }).where(lotWhere(from.id));
    const existing = toLots.find((l) => keyOf(l) === keyOf(lot));
    if (existing) {
      const units = existing.units + moved;
      const avgCost = Math.round((existing.units * existing.avgCost + moved * lot.avgCost) / units);
      await tx.update(shipCargo).set({ units, avgCost }).where(lotWhere(to.id));
    } else {
      await tx.insert(shipCargo).values({ shipId: to.id, commodity: lot.commodity, units: moved, contraband: lot.contraband, avgCost: lot.avgCost });
    }
  }
  return movedTotal;
}

export async function upgradeShipStat(
  db: Db,
  input: { playerId: string; stat: UpgradeStat; catalog: ShipCatalog; toTier?: number }
): Promise<{ ship: ShipRow; player: PlayerRow; tier: number; gain: number; cost: number }> {
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const { port } = await requireShipyard(tx, player, input.catalog);
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No active ship");

    const shipClass = classOf(input.catalog, ship.classKey);
    const tech = normalizeTech(ship.upgrades);
    const tierKey = (
      { holds: "holdTier", shields: "shieldTier", fighters: "fighterTier", torps: "torpTier" } as const
    )[input.stat];
    const currentTier = tech[tierKey];
    const next = nextUpgrade(shipClass, input.stat, currentTier);
    if (!next) throw new ShipError("MAXED", `${input.stat} is fully upgraded`);
    const toTier = input.toTier ?? next.tier;
    if (!Number.isInteger(toTier) || toTier <= currentTier) {
      throw new ShipError("MAXED", `Target tier must be above the current tier (${currentTier})`);
    }
    const jump = upgradeCostsThrough(shipClass, input.stat, currentTier, toTier);
    if (jump.steps.length === 0 || jump.steps[jump.steps.length - 1]?.tier !== toTier) {
      throw new ShipError("MAXED", `${input.stat} cannot reach tier ${toTier}`);
    }
    // A tier that adds NOTHING must not be sold. `upgradeLadder` derives gain
    // from `base × cap`, which is 0 when the hull's base stat is 0 — but the
    // cost comes from `baseCosts` and is never 0. The starter_scout has
    // fighters 0 and torps 0, so the only hull a new captain owns advertised
    // five fighter tiers and five torpedo tiers, each charging real credits
    // for zero capacity and permanently consuming the tier slot. 1,440 cr out
    // of a 5,000 cr starting stake, with no feedback that nothing happened.
    if (jump.steps.some((s) => s.gain <= 0)) {
      throw new ShipError("MAXED", `This hull cannot mount ${input.stat} — the upgrade would add nothing`);
    }
    // §4 service discount on upgrades at own-faction yards.
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    const mult = serviceMultiplierFor(player, [port.archetype], factions);
    const cost = Math.round(jump.totalCost * mult);
    if (player.credits < cost) {
      throw new ShipError("INSUFFICIENT_CREDITS", `Costs ${cost} credits; you have ${player.credits}`);
    }

    const [updatedShip] = await tx
      .update(ships)
      .set({
        [input.stat]: ship[input.stat] + jump.totalGain,
        upgrades: { ...tech, [tierKey]: toTier },
      })
      .where(eq(ships.id, ship.id))
      .returning();
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_upgrade", amount: cost });
    return { ship: updatedShip!, player: updatedPlayer!, tier: toTier, gain: jump.totalGain, cost };
  });
}

export async function installOrUpgradeDrive(
  db: Db,
  input: {
    playerId: string;
    drive: "warp" | "tesseract" | "starnav";
    catalog: ShipCatalog;
    curve: import("@bbs/domain").XpCurve;
    /** Target level after the purchase (#587). Omit = next step only. */
    toLevel?: number;
  }
): Promise<{ ship: ShipRow; player: PlayerRow; cost: number; level: number }> {
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const { port } = await requireShipyard(tx, player, input.catalog);
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No active ship");

    const shipClass = classOf(input.catalog, ship.classKey);
    const tech = normalizeTech(ship.upgrades);
    const d = input.catalog.drives;
    let cost: number;
    let level: number;

    if (input.drive === "warp") {
      const fromLevel = tech.warpDrive.installed ? tech.warpDrive.level : 0;
      if (fromLevel >= d.warp.maxLevel) throw new ShipError("MAXED", "Warp drive is at maximum level");
      if (!tech.warpDrive.installed) {
        if (shipClass.tier < d.warp.minHullTier) {
          throw new ShipError("DRIVE_GATE", `Warp drives need a tier-${d.warp.minHullTier}+ hull`);
        }
        if (player.xp < d.warp.minXp) throw new ShipError("DRIVE_GATE", `Warp drives require ${d.warp.minXp} XP`);
      }
      level = input.toLevel ?? fromLevel + 1;
      if (!Number.isInteger(level) || level <= fromLevel) {
        throw new ShipError("DRIVE_GATE", `Target level must be above the current level (${fromLevel})`);
      }
      if (level > d.warp.maxLevel) throw new ShipError("MAXED", `Warp drive caps at level ${d.warp.maxLevel}`);
      const jump = driveCostsThrough(d, "warp", fromLevel, level);
      if (jump.steps.length === 0) throw new ShipError("DRIVE_GATE", `Nothing to install toward level ${level}`);
      cost = jump.totalCost;
      tech.warpDrive = { installed: true, level };
    } else if (input.drive === "tesseract") {
      if (tech.tesseract.installed) throw new ShipError("ALREADY_INSTALLED", "Tesseract drive already installed");
      if (shipClass.tier < d.tesseract.minHullTier) {
        throw new ShipError("DRIVE_GATE", "Tesseract drives need a tier-5 hull");
      }
      // Recompute from XP, never trust the stored mirror. `players.level` is
      // DERIVED (util/xp.ts) and only as fresh as the last write path that
      // remembered to update it — this was the ONE gate in the game reading
      // the mirror instead of the curve, so it silently disagreed with the
      // `upgrade/tesseract` gate in routers/ship.ts whenever the two drifted.
      // Same two-gates-one-door shape as the 2026-08-04 unobtainability bug.
      if (levelForXp(player.xp, input.curve) < d.tesseract.minLevel) {
        throw new ShipError("DRIVE_GATE", `Tesseract drives require level ${d.tesseract.minLevel}`);
      }
      if (input.toLevel !== undefined && input.toLevel !== 1) {
        throw new ShipError("DRIVE_GATE", "Tesseract drive installs at level 1 only");
      }
      level = 1;
      cost = driveStepCost(d, "tesseract", 1);
      tech.tesseract = { installed: true };
    } else {
      const fromLevel = tech.starNav.installed ? tech.starNav.level : 0;
      if (fromLevel >= d.starnav.maxLevel) throw new ShipError("MAXED", "StarNav is at maximum level");
      level = input.toLevel ?? fromLevel + 1;
      if (!Number.isInteger(level) || level <= fromLevel) {
        throw new ShipError("DRIVE_GATE", `Target level must be above the current level (${fromLevel})`);
      }
      if (level > d.starnav.maxLevel) throw new ShipError("MAXED", `StarNav caps at level ${d.starnav.maxLevel}`);
      // Fail CLOSED on missing gates (validateShipCatalog also rejects a short ladder).
      for (let step = fromLevel + 1; step <= level; step++) {
        const gate = d.starnav.xpGates[step - 1];
        if (gate === undefined) throw new ShipError("DRIVE_GATE", `StarNav level ${step} has no XP gate configured`);
        if (player.xp < gate) {
          throw new ShipError(
            "DRIVE_GATE",
            step === 1 ? `StarNav requires ${gate} XP` : `StarNav level ${step} requires ${gate} XP`
          );
        }
      }
      const jump = driveCostsThrough(d, "starnav", fromLevel, level);
      if (jump.steps.length === 0) throw new ShipError("DRIVE_GATE", `Nothing to install toward level ${level}`);
      cost = jump.totalCost;
      tech.starNav = { installed: true, level };
    }

    // §4 service discount on drive installs/upgrades at own-faction yards.
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    cost = Math.round(cost * serviceMultiplierFor(player, [port.archetype], factions));
    if (player.credits < cost) {
      throw new ShipError("INSUFFICIENT_CREDITS", `Costs ${cost} credits; you have ${player.credits}`);
    }
    const [updatedShip] = await tx.update(ships).set({ upgrades: tech }).where(eq(ships.id, ship.id)).returning();
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_upgrade", amount: cost });
    return { ship: updatedShip!, player: updatedPlayer!, cost, level };
  });
}

export async function renameShip(
  db: Db,
  input: { playerId: string; name: string; catalog: ShipCatalog }
): Promise<{ ship: ShipRow; player: PlayerRow; cost: number }> {
  const valid = validateHandle(input.name, ENTITY_NAME_BOUNDS);
  if (!valid.ok) throw new ShipError("BAD_NAME", valid.reason);
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No active ship");
    // v1: wallet only, no bank fallback, no cooldown (lastRenamed recorded but never checked).
    if (player.credits < input.catalog.renameCost) {
      throw new ShipError("INSUFFICIENT_CREDITS", `Renaming costs ${input.catalog.renameCost} credits`);
    }
    const [updatedShip] = await tx.update(ships).set({ name: valid.handle }).where(eq(ships.id, ship.id)).returning();
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - input.catalog.renameCost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_rename", amount: input.catalog.renameCost });
    // v2.0.7: report what was charged — the client toast quotes it.
    return { ship: updatedShip!, player: updatedPlayer!, cost: input.catalog.renameCost };
  });
}

/**
 * Port repair (v1 repairV1): to full, wallet-then-bank with no fee. Turn
 * cost reads `turn_costs.repair` (progression §5) — shipped 0 (v1 parity:
 * no turn cost; the spec tables "repair 2" as a season option). A
 * nothing-to-repair call stays a free no-op. `repairArchetypes` is
 * data-driven — archetypes whose market-catalog services include "repair"
 * (v1 hardcoded a list; the world spec owns which archetypes carry the
 * service).
 */
export async function repairAtPort(
  db: Db,
  input: { playerId: string; catalog: ShipCatalog; repairArchetypes: string[]; now?: Date }
): Promise<{ ship: ShipRow; player: PlayerRow; cost: number; repaired: { shields: number; fighters: number; torps: number; hull: number } }> {
  const now = input.now ?? new Date();
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const portRows = await tx
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    const repairPorts = portRows.filter((p) => input.repairArchetypes.includes(p.archetype));
    if (repairPorts.length === 0) {
      throw new ShipError("NO_REPAIR", "No repair services in this sector");
    }

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No active ship");

    const shipClass = classOf(input.catalog, ship.classKey);
    const max = maxStatsFor(shipClass, normalizeTech(ship.upgrades));
    // Faction service discount (factions spec §4 — v1's dead #1065 leg, wired):
    // best own-faction multiplier among local repair ports.
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    const serviceMultiplier = serviceMultiplierFor(player, repairPorts.map((p) => p.archetype), factions);
    const cost = Math.round(repairCost(ship, max, input.catalog.repair) * serviceMultiplier);
    // What THIS repair restores, per stat (v2.0.7) — the client modal renders
    // real deltas instead of "already at full strength". Repair is damage
    // control ONLY (2026-08-04 balance ruling): hull + shields come back,
    // fighters and torpedoes are bought at ship.restock, which a
    // repair-to-full was quietly making dead code.
    const repaired = {
      shields: Math.max(0, max.shields - ship.shields),
      fighters: 0,
      torps: 0,
      hull: Math.max(0, max.hull - ship.hull),
    };
    if (cost === 0) return { ship, player, cost: 0, repaired };

    // Wallet first, bank fallback with no fee (v1 repairV1:151-176).
    if (player.credits + player.bankCredits < cost) {
      throw new ShipError("INSUFFICIENT_CREDITS", `Repairs cost ${cost} credits`);
    }
    const fromWallet = Math.min(player.credits, cost);
    const fromBank = cost - fromWallet;
    // turn_costs.repair (progression §5) — 0 at the shipped default.
    const turnFields = await spendTurns(tx, player, (await getTurnCosts(tx as never, player.galaxyId)).costs.repair, now);

    // Hull spec §7: port repair restores hull too — the ONLY way hull comes
    // back. Munitions are deliberately untouched (see `repaired` above).
    const [updatedShip] = await tx
      .update(ships)
      .set({ shields: max.shields, hull: max.hull })
      .where(eq(ships.id, ship.id))
      .returning();
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - fromWallet, bankCredits: player.bankCredits - fromBank, ...turnFields })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "repairs", amount: fromWallet + fromBank, now });
    return { ship: updatedShip!, player: updatedPlayer!, cost, repaired };
  });
}


/**
 * Restock bays (walkthrough item 20): buy fighters/torpedoes anywhere the
 * market catalog's `shipyard` service operates (the three starports).
 * WALLET-ONLY — the bank is never auto-drawn. Quantities clamp to the
 * maxStatsFor ceilings (THE one max-stats path: purchased stat tiers
 * included), so you pay only for what actually loads.
 */
export async function restockShip(
  db: Db,
  input: { playerId: string; fighters: number; torps: number; catalog: ShipCatalog; shipyardArchetypes: string[] }
): Promise<{ ship: ShipRow; player: PlayerRow; bought: { fighters: number; torps: number }; cost: number }> {
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const portRows = await tx
      .select({ archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    const bayPorts = portRows.filter((p) => input.shipyardArchetypes.includes(p.archetype));
    if (bayPorts.length === 0) {
      throw new ShipError("NO_SHIPYARD", "No restock bays in this sector");
    }

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No active ship");

    const shipClass = classOf(input.catalog, ship.classKey);
    const max = maxStatsFor(shipClass, normalizeTech(ship.upgrades));
    const bought = {
      fighters: Math.min(Math.max(0, input.fighters), Math.max(0, max.fighters - ship.fighters)),
      torps: Math.min(Math.max(0, input.torps), Math.max(0, max.torps - ship.torps)),
    };
    if (bought.fighters === 0 && bought.torps === 0) {
      throw new ShipError("MAXED", "Fighter and torpedo bays are already at capacity");
    }
    // §4 service discount on restock at own-faction ports.
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    const cost = Math.round(
      (bought.fighters * input.catalog.restock.perFighter + bought.torps * input.catalog.restock.perTorp) *
        serviceMultiplierFor(player, bayPorts.map((p) => p.archetype), factions)
    );
    // Wallet only: bank balances do not pay for ordnance restocks.
    if (player.credits < cost) {
      throw new ShipError("INSUFFICIENT_CREDITS", `Restock costs ${cost} credits; you have ${player.credits} on hand`);
    }

    const [updatedShip] = await tx
      .update(ships)
      .set({ fighters: ship.fighters + bought.fighters, torps: ship.torps + bought.torps })
      .where(eq(ships.id, ship.id))
      .returning();
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "munitions", amount: cost });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "ShipRestocked",
      payload: { fighters: bought.fighters, torps: bought.torps, cost },
    });
    return { ship: updatedShip!, player: updatedPlayer!, bought, cost };
  });
}

/**
 * Tech hub storefront: the catalog with every gate server-evaluated for this
 * player + active ship (installed / level / faction lock). The client renders
 * these rows verbatim — no client-side copies of costs, gates, or effects.
 */
export async function techhubCatalogFor(
  db: Db,
  input: {
    player: PlayerRow;
    catalog: import("@bbs/domain").TechhubCatalog;
    curve: import("@bbs/domain").XpCurve;
    techhubArchetypes: string[];
  }
): Promise<{
  playerLevel: number;
  modules: Array<{
    key: string;
    name: string;
    cost: number;
    minLevel: number;
    factionLock: "federation" | "pirate" | null;
    description: string;
    installed: boolean;
    canInstall: boolean;
    denial: string | null;
  }>;
}> {
  const { levelForXp } = await import("@bbs/domain");
  const { player } = input;
  const portRows = await db
    .select({ id: ports.id, archetype: ports.archetype })
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  if (!portRows.some((p) => input.techhubArchetypes.includes(p.archetype))) {
    throw new ShipError("NO_SHIPYARD", "No tech hub operates here");
  }
  // Capital docking gate (§4 — query flavor: alignment only).
  await assertDockedForQuery(db, player, portRows);
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const modules = normalizeTech(ship?.upgrades).modules;
  const playerLevel = levelForXp(player.xp, input.curve);
  // memberAlignment is a season knob — read the galaxy's FactionConfig,
  // same as buyShip/shipyardCatalog, never the defaults.
  const factions = await getFactionConfig(db, player.galaxyId);
  const side = factionSideOf(player.alignment, factions);
  return {
    playerLevel,
    modules: input.catalog.modules.map((m) => {
      const installed = !!modules[m.key];
      let denial: string | null = null;
      if (installed) denial = "Already fitted";
      else if (playerLevel < m.minLevel) denial = `Requires level ${m.minLevel}`;
      else if (m.factionLock && side !== m.factionLock) denial = `Requires ${m.factionLock} allegiance`;
      return {
        key: m.key,
        name: m.name,
        cost: m.cost,
        minLevel: m.minLevel,
        factionLock: m.factionLock ?? null,
        description: m.description,
        installed,
        canInstall: denial === null,
        denial,
      };
    }),
  };
}

/** Tech hub: install a one-per-ship module (upgrade/research-service ports). */
export async function installTechModule(
  db: Db,
  input: {
    playerId: string;
    moduleKey: string;
    catalog: import("@bbs/domain").TechhubCatalog;
    curve: import("@bbs/domain").XpCurve;
    techhubArchetypes: string[];
  }
): Promise<{ ship: ShipRow; player: PlayerRow; cost: number }> {
  const { techModule, levelForXp, factionSideOf } = await import("@bbs/domain");
  const module = techModule(input.catalog, input.moduleKey);
  if (!module) throw new ShipError("UNKNOWN_CLASS", `Unknown module: ${input.moduleKey}`);
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const portRows = await tx
      .select({ archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    if (!portRows.some((p) => input.techhubArchetypes.includes(p.archetype))) {
      throw new ShipError("NO_SHIPYARD", "No tech hub operates here");
    }
    if (levelForXp(player.xp, input.curve) < module.minLevel) {
      throw new ShipError("PURCHASE_GATE", `Requires level ${module.minLevel}`);
    }
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    if (module.factionLock && factionSideOf(player.alignment, factions) !== module.factionLock) {
      throw new ShipError("PURCHASE_GATE", `Requires ${module.factionLock} allegiance`);
    }
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new ShipError("NO_SUCH_SHIP", "No active ship");
    const tech = normalizeTech(ship.upgrades);
    if (tech.modules[module.key]) throw new ShipError("ALREADY_INSTALLED", `${module.name} is already fitted`);
    if (player.credits < module.cost) throw new ShipError("INSUFFICIENT_CREDITS", `Costs ${module.cost} credits`);

    const upgrades = { ...tech, modules: { ...tech.modules, [module.key]: true } };
    const [updatedShip] = await tx.update(ships).set({ upgrades }).where(eq(ships.id, ship.id)).returning();
    // Spending at the yard is an action — it drops the cloak (v1 #815).
    await breakCloak(tx, player.id);
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - module.cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "ship_upgrade", amount: module.cost });
    return { ship: updatedShip!, player: updatedPlayer!, cost: module.cost };
  });
}
