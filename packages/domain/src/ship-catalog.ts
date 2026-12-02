/**
 * Ship catalog + upgrade math — port of v1 `utils/shipClasses.ts`,
 * `ship/upgradeV1.ts` (#829 milestone ladder), and `types/resourceTypes.ts`
 * COMBAT_TIER_SHAPE. Catalog VALUES ship as game_config (`ship_classes`);
 * these are the shapes, the tier math, and the purchase rules.
 *
 * Tier-5 `specialAbility` rows are carried as DATA: v1 never wired them (the
 * ability handlers matched a different type vocabulary — scout 2026-07-08);
 * the design review decided they become real, and that wiring lands with the
 * combat module.
 */

import { techHoldBonus, techShieldBonus } from "./techhub.js";
import { xpForLevel, type ProgressionConfig } from "./progression.js";
import { HULL_MAX_TIER, hullTierGateXp, type HullTier } from "./hull-tier-gates.js";

export interface ShipAbility {
  type:
    | "combat_bonus" // damage multiplier (attacker) / defense (defender) — resolver
    | "versatility_bonus" // damage AND defense multiplier — resolver
    | "cargo_bonus" // extra cargo LOOT fraction on combat wins (v1 T5 semantic kept)
    | "cargo_capacity_bonus" // extra effective holds: floor(value × base holds), like cargo_compressors
    | "hidden_compartments" // extra contraband volume hidden from customs: floor(value × holds)
    | "raid_loot_bonus" // multiplies siege/raid loot (port skim/raze, planet storage + wallet)
    | "siege_bonus" // multiplies attacker power in port/planet sieges
    | "retreat_chance_bonus" // additive retreat chance when defending — resolver
    | "sensor_edge" // counts as advanced_sensors vs stealth + VALUE in effective StarNav for cloak reveal (T3 +1, T4 +2)
    | "defense_bonus" // defense multiplier when defending — resolver
    // ── Epic signature abilities (grant-only hulls, 2026-07-15) ──────────────
    | "council_writ" // FSS Writ: sensor_edge PLUS the patrol_transponder effect (no patrol encounters) — npc entry roll + cloak reveal
    | "sensor_mastery" // Cartographer's Dream: sees through cloaks at ANY StarNav + +1 effective scan level (passive sweep)
    | "warrant_tracking"; // The Warrant: limpets latched from this planter's plants never expire — latch-time wiring
  value: number;
  description: string;
}

/** Value of one ability type on a hull (0 when absent) — THE ability read path. */
export function abilityValueOf(shipClass: ShipClassRow | null | undefined, type: ShipAbility["type"]): number {
  return shipClass?.specialAbility?.type === type ? shipClass.specialAbility.value : 0;
}

/**
 * Extra holds from the trading line's cargo_capacity_bonus signature ability —
 * floor(pct × BASE holds), the same convention as cargo_compressors.
 */
export function abilityHoldBonus(shipClass: ShipClassRow | null | undefined): number {
  if (!shipClass) return 0;
  return Math.floor(shipClass.baseStats.holds * abilityValueOf(shipClass, "cargo_capacity_bonus"));
}

/**
 * Cartographer's Dream sensor_mastery: +1 EFFECTIVE StarNav for the passive
 * scanner sweep (range AND detail tiers) — actual StarNav data untouched,
 * the same convention as sensor_edge's cloak-reveal +1.
 */
export function sensorScanBonus(shipClass: ShipClassRow | null | undefined): number {
  return shipClass?.specialAbility?.type === "sensor_mastery" ? 1 : 0;
}

/**
 * FSS Writ of the Council: the patrol_transponder tech-module effect is
 * built into the hull — Federation patrols never materialize. Unlike the
 * module (which demands federation side), the Writ IS the authority: it
 * waves its bearer through regardless of current alignment.
 */
export function wavesThroughPatrols(shipClass: ShipClassRow | null | undefined): boolean {
  return shipClass?.specialAbility?.type === "council_writ";
}

/** Passive-sweep range ceiling every hull shares (v1: StarNav 3+ resolves 3 hops). */
export const STARNAV_MAX_RANGE = 3;
/**
 * Cartographer's Dream (#383): its sweep reaches one hop further than any
 * other hull — range 4 — so its +1 effective StarNav still buys something at
 * StarNav 4–5, where the shared range cap (3) and the detail table's top row
 * used to swallow it whole.
 */
export const SENSOR_MASTERY_RANGE = 4;

/** The passive sweep's hop ceiling for this hull (THE one copy — nav.starNavRange takes it). */
export function scanRangeCap(shipClass: Pick<ShipClassRow, "specialAbility"> | null | undefined): number {
  return shipClass?.specialAbility?.type === "sensor_mastery" ? SENSOR_MASTERY_RANGE : STARNAV_MAX_RANGE;
}

/**
 * FSS Writ of the Council (#383): +10% defence when defending, on top of its
 * sensor edge (the resolver's `council_writ` case reads this).
 */
export const COUNCIL_WRIT_DEFENSE_BONUS = 0.1;

export interface ShipClassRow {
  key: string;
  name: string;
  role: string;
  faction: "Federation" | "Pirate" | null;
  /** Hull tier 1–7 (W3 #379 added T6/T7 above the original five). */
  tier: HullTier;
  cost: number;
  xpRequired: number;
  baseStats: { holds: number; shields: number; fighters: number; torps: number; hull: number };
  escape: number;
  /** hull cap is 0 today (no shipyard hull tiers — hull spec §2.1 door-open shape). */
  upgradeCaps: { holds: number; shields: number; fighters: number; torps: number; hull: number };
  baseCosts: { holds: number; shields: number; fighters: number; torps: number; hull: number };
  /** Dormant gate (v1 #1062 scaffolding) — enforcement arrives with factions. */
  factionLocked: boolean;
  specialAbility: ShipAbility | null;
  /**
   * Epic hulls (2026-07-15): grant-only chase content — commissioned by an
   * epic goal claim, NEVER stocked or buyable (cost 0, xpRequired 0; the
   * ladder is the gate). Season-scoped like every ship.
   */
  epic?: boolean;
  /**
   * Epic ascension (#383): set on an epic's T6/T7 rows only — the key of the
   * T5 commission row (the one the goal ladder names) it ascends from. An
   * epic's family is {commission row} ∪ {rows naming it here}; stats at each
   * tier are generated from the epic's line template at that tier.
   */
  epicFamily?: string;
}

// ---------------------------------------------------------------------------
// Epic ascension (#383): an epic hull rises with its owner — T6 at the T6
// hull gate (L85), T7 at the T7 gate (Legend 5).
// ---------------------------------------------------------------------------

/** The commission (T5) key an epic row belongs to; a non-epic row is its own family. */
export function epicFamilyOf(shipClass: Pick<ShipClassRow, "key" | "epicFamily">): string {
  return shipClass.epicFamily ?? shipClass.key;
}

/** Every catalog row in an epic's family, ascending by tier. */
export function epicFamilyRows(catalog: Pick<ShipCatalog, "classes">, family: string): ShipClassRow[] {
  return catalog.classes.filter((c) => c.epic && epicFamilyOf(c) === family).sort((a, b) => a.tier - b.tier);
}

/**
 * The family row an epic flies as at `tier`: the exact tier when the catalog
 * carries it, else the highest row below it (never above), else the
 * commission row itself. Null for an unknown family.
 */
export function epicRowAt(catalog: Pick<ShipCatalog, "classes">, family: string, tier: number): ShipClassRow | null {
  const rows = epicFamilyRows(catalog, family);
  if (rows.length === 0) return null;
  return [...rows].reverse().find((r) => r.tier <= tier) ?? rows[0]!;
}

/**
 * The stat columns a ship row STORES (base + purchased rung gains) — no
 * read-time module/ability bonuses. maxStatsFor layers those on top.
 */
export function storedCeilingsFor(shipClass: ShipClassRow, tech: ShipTech): Record<CatalogStat, number> {
  const gained = (stat: CatalogStat, tier: number) => {
    let sum = shipClass.baseStats[stat];
    for (let t = 1; t <= tier; t++) sum += nextUpgrade(shipClass, stat, t - 1)?.gain ?? 0;
    return sum;
  };
  return {
    holds: gained("holds", tech.holdTier),
    shields: gained("shields", tech.shieldTier),
    fighters: gained("fighters", tech.fighterTier),
    torps: gained("torps", tech.torpTier),
    hull: gained("hull", tech.hullTier),
  };
}

/**
 * The stat columns after an epic ascends `from` → `to` (#383). Purchased
 * rungs carry over BY COUNT (the upgrades jsonb is untouched): every rung's
 * gain is a fraction of base, so each one is re-derived on the new tier's
 * base — a maxed T5 epic is a maxed T6 epic. Each column moves by exactly
 * the change in its stored ceiling, so damage carried (shields, hull,
 * fighters/torps spent) stays carried and nothing is refilled for free.
 * No refund, no charge; the NEXT rung bought is priced on the new tier.
 */
export function epicAscendedStats(
  from: ShipClassRow,
  to: ShipClassRow,
  ship: { holds: number; shields: number; fighters: number; torps: number; hull: number; upgrades: unknown }
): { holds: number; shields: number; fighters: number; torps: number; hull: number } {
  const tech = normalizeTech(ship.upgrades);
  const before = storedCeilingsFor(from, tech);
  const after = storedCeilingsFor(to, tech);
  const move = (stat: CatalogStat) => Math.max(0, ship[stat] + after[stat] - before[stat]);
  return { holds: move("holds"), shields: move("shields"), fighters: move("fighters"), torps: move("torps"), hull: move("hull") };
}

/**
 * A hull line: one faction's hulls in the named roles. "Neutral" matches the
 * spine hulls whose catalog `faction` is null (factions spec §6).
 */
export interface HullLineFilter {
  faction: "Federation" | "Pirate" | "Neutral";
  roles: string[];
}

/**
 * What a shipyard stocks: a whole faction (v1 shape, stored catalogs keep
 * working) or explicit hull LINES (factions spec §6 stocking rule: each
 * faction starport = its own line + the neutral spine; the Merchant
 * Exchange = the neutral spine only).
 */
export type SoldAtEntry = "Federation" | "Pirate" | { lines: HullLineFilter[] };

function lineMatchesFaction(line: HullLineFilter, faction: ShipClassRow["faction"]): boolean {
  return line.faction === "Neutral" ? faction === null : faction === line.faction;
}

/** Whether a shipyard stocking `entry` sells this hull. THE one stocking path — epic hulls are grant-only, never stocked (even by v1 whole-faction entries). */
export function hullStockedAt(entry: SoldAtEntry, shipClass: ShipClassRow): boolean {
  if (shipClass.epic) return false;
  if (typeof entry === "string") return shipClass.faction === entry;
  return entry.lines.some((l) => lineMatchesFaction(l, shipClass.faction) && l.roles.includes(shipClass.role));
}

/**
 * Display label for a shipyard's allegiance: the single faction line it
 * carries beyond the neutral spine (stardock → Federation, pirate_haven →
 * Pirate), Neutral when it stocks no faction line or mixes both.
 */
export function shipyardFactionLabel(entry: SoldAtEntry): "Federation" | "Pirate" | "Neutral" {
  if (typeof entry === "string") return entry;
  const factions = new Set(entry.lines.map((l) => l.faction).filter((f) => f !== "Neutral"));
  if (factions.size === 1) return [...factions][0] as "Federation" | "Pirate";
  return "Neutral";
}

export interface ShipCatalog {
  classes: ShipClassRow[];
  /**
   * Where hulls are sold: port archetype → faction or hull lines stocked there.
   * Membership here IS the server's "this port is a shipyard" test (buy, sell,
   * upgrades, drives, the hangar), so its keys must be exactly the archetypes
   * that run the `shipyard` port service — the service list is what the client
   * draws and what restock / limpet sweeps gate on (pinned by a domain test).
   */
  soldAt: Record<string, SoldAtEntry>;
  resaleRate: number;
  renameCost: number;
  /**
   * Restock bay unit prices (walkthrough item 20): fighters/torps bought at
   * shipyard-service ports, wallet-only, capped at maxStatsFor ceilings.
   */
  restock: { perFighter: number; perTorp: number };
  /**
   * Port repair rates — shields + hull only (munitions are bought at the
   * restock bay). perHull is deliberately the priciest rate (hull spec §7).
   * Stored catalogs may still carry the retired perFighter/perTorp keys; they
   * are tolerated and ignored.
   */
  repair: { perShield: number; perHull: number; minCost: number };
  drives: {
    warp: {
      installCost: number;
      minHullTier: number;
      minXp: number;
      upgradeCostPerLevel: number;
      maxLevel: number;
      /**
       * The gate expressed as a LADDER LEVEL (100-ladder, 2026-08-16). When
       * present, {@link deriveCatalogGatesForCurve} recomputes `minXp` from it
       * on the galaxy's own curve, so the gate lands at the same fraction of
       * every season. Absent on legacy stored rows — their absolute `minXp`
       * stays authoritative, untouched mid-season.
       */
      minLadderLevel?: number;
    };
    tesseract: { installCost: number; minHullTier: number; minLevel: number };
    starnav: {
      installCost: number;
      upgradeCostPerLevel: number;
      maxLevel: number;
      xpGates: number[];
      /** Same convention as warp.minLadderLevel — one ladder level per StarNav level. */
      ladderLevelGates?: number[];
    };
  };
  /**
   * Drive refit fee on a hull swap (#350): the fraction of the drives' catalog
   * value charged to move them onto the new hull. Optional — stored catalogs
   * predating it read {@link DEFAULT_DRIVE_REFIT_RATE} (no console paste).
   */
  driveRefitRate?: number;
}

export type UpgradeStat = "holds" | "shields" | "fighters" | "torps";
/** Stats the tier-ladder math accepts — hull rides the shape at cap 0 (hull spec §2.1). */
export type CatalogStat = UpgradeStat | "hull";
export const UPGRADE_MAX_TIER = 5;

/**
 * v1 HOLD_UPGRADE_TIERS: fraction of total allowed gain per tier + cost multiplier.
 *
 * Rung prices FLATTENED (#366, plan §6.5 E3): v1's [8,16,40,100,300] made
 * maxing a T1's holds cost more than a T4 hull, so upgrading the hull you
 * fly was never a real choice. Now [8,16,30,50,80]. Gains are unchanged —
 * only what a NEW rung purchase costs; rungs already bought stay bought
 * (no refunds, nothing re-priced on the ship).
 */
const HOLD_TIERS = [
  { fraction: 0.3, costMultiplier: 8 },
  { fraction: 0.2, costMultiplier: 16 },
  { fraction: 0.2, costMultiplier: 30 },
  { fraction: 0.15, costMultiplier: 50 },
  { fraction: 0.15, costMultiplier: 80 },
];

/**
 * v1 COMBAT_TIER_SHAPE (total 0.80): cumulative fraction of base × cap per tier.
 * Rung prices flattened (#366): v1 [8,16,28,44,64] → [8,16,24,32,40].
 */
const COMBAT_TIERS = [
  { cumulative: 0.25, costMultiplier: 8 },
  { cumulative: 0.45, costMultiplier: 16 },
  { cumulative: 0.6, costMultiplier: 24 },
  { cumulative: 0.7, costMultiplier: 32 },
  { cumulative: 0.8, costMultiplier: 40 },
];
const COMBAT_SHAPE_TOTAL = 0.8;

export interface UpgradeTierQuote {
  tier: number;
  gain: number;
  cost: number;
}

/**
 * The full 5-tier ladder for one stat on one hull. Gains sum EXACTLY to
 * floor(base × cap): holds distribute the rounding remainder to the earliest
 * tiers (v1 computeHoldTiers); combat stats diff floored cumulatives.
 */
export function upgradeLadder(shipClass: ShipClassRow, stat: CatalogStat): UpgradeTierQuote[] {
  const base = shipClass.baseStats[stat];
  const cap = shipClass.upgradeCaps[stat];
  const totalAllowed = Math.floor(base * cap);
  const baseCost = shipClass.baseCosts[stat];

  if (stat === "holds") {
    const gains = HOLD_TIERS.map((t) => Math.floor(totalAllowed * t.fraction));
    let remainder = totalAllowed - gains.reduce((a, b) => a + b, 0);
    for (let i = 0; i < gains.length && remainder > 0; i++, remainder--) gains[i]!++;
    return HOLD_TIERS.map((t, i) => ({ tier: i + 1, gain: gains[i]!, cost: Math.floor(baseCost * t.costMultiplier) }));
  }

  // Cumulative-floor then diff: tier-5 cumulative = floor(base × cap) exactly
  // (v1 cumulativeTierBonus, resourceTypes.ts:84-114).
  let prevCumulative = 0;
  return COMBAT_TIERS.map((t, i) => {
    const cumulative = Math.floor(base * cap * (t.cumulative / COMBAT_SHAPE_TOTAL));
    const gain = cumulative - prevCumulative;
    prevCumulative = cumulative;
    return { tier: i + 1, gain, cost: Math.floor(baseCost * t.costMultiplier) };
  });
}

/** Quote the NEXT tier (currentTier 0-5), or null when maxed. */
export function nextUpgrade(shipClass: ShipClassRow, stat: CatalogStat, currentTier: number): UpgradeTierQuote | null {
  if (currentTier >= UPGRADE_MAX_TIER) return null;
  return upgradeLadder(shipClass, stat)[currentTier] ?? null;
}

/** Ship tech state, normalized from the ships.upgrades jsonb. */
export interface ShipTech {
  holdTier: number;
  shieldTier: number;
  fighterTier: number;
  torpTier: number;
  /** Always 0 today — hull tiers are not sold; shape kept open (hull spec §2.1). */
  hullTier: number;
  warpDrive: { installed: boolean; level: number };
  tesseract: { installed: boolean };
  starNav: { installed: boolean; level: number };
  modules: Record<string, boolean>;
  /**
   * #380 second module slot (luxury): the module key this hull's extra slot
   * carries a second copy of, or null (no slot bought / slot empty). Lives on
   * the hull row — it stays with a parked hull and goes with a sold or
   * destroyed one. Optional so literals predating it stay valid.
   */
  extraModule?: string | null;
}

export function normalizeTech(upgrades: unknown): ShipTech {
  const u = (upgrades ?? {}) as Partial<ShipTech>;
  return {
    holdTier: u.holdTier ?? 0,
    shieldTier: u.shieldTier ?? 0,
    fighterTier: u.fighterTier ?? 0,
    torpTier: u.torpTier ?? 0,
    hullTier: u.hullTier ?? 0,
    warpDrive: { installed: u.warpDrive?.installed ?? false, level: u.warpDrive?.level ?? 0 },
    tesseract: { installed: u.tesseract?.installed ?? false },
    starNav: { installed: u.starNav?.installed ?? false, level: u.starNav?.level ?? 0 },
    modules: (u as { modules?: Record<string, boolean> }).modules ?? {},
    extraModule: typeof u.extraModule === "string" ? u.extraModule : null,
  };
}

/**
 * Effective max stats — THE one place ship ceilings are computed: base +
 * purchased tier gains, plus dynamic tech-module bonuses (cargo_compressors
 * holds, shield_booster shields — each floor(pct × BASE stat), computed from
 * the module flag at read time, never snapshotted into the stat columns).
 * Repair-to-full, trade capacity, screens, and the shield-regen boundary
 * tick all read through here.
 */
export function maxStatsFor(shipClass: ShipClassRow, tech: ShipTech) {
  const stored = storedCeilingsFor(shipClass, tech);
  return {
    holds: stored.holds + techHoldBonus(shipClass.baseStats.holds, tech.modules, tech.extraModule) + abilityHoldBonus(shipClass),
    shields: stored.shields + techShieldBonus(shipClass.baseStats.shields, tech.modules, tech.extraModule),
    fighters: stored.fighters,
    torps: stored.torps,
    hull: stored.hull,
  };
}

/**
 * Effective cargo capacity for a ship ROW (whose `holds` column already
 * carries base + purchased tier gains): stored holds + the compressor bonus.
 * Every cargo-space check (trade buy, fence buy, planet withdrawal, trader
 * encounter, combat loot) reads capacity through this one path.
 */
export function effectiveHoldsOf(
  shipClass: ShipClassRow | null | undefined,
  ship: { holds: number; upgrades: unknown }
): number {
  if (!shipClass) return ship.holds;
  const tech = normalizeTech(ship.upgrades);
  return ship.holds + techHoldBonus(shipClass.baseStats.holds, tech.modules, tech.extraModule) + abilityHoldBonus(shipClass);
}

/**
 * Re-express the catalog's XP gates on a specific season's curve.
 *
 * The catalog's absolute XP numbers (`xpRequired`, `starnav.xpGates`,
 * `warp.minXp`) are LADDER positions in disguise — but baked as absolutes,
 * they are only correct for the one divisor they were computed under. Give
 * every season its own divisor (pinSeasonProgression) and the absolutes land
 * at the wrong fraction of every other season: on a 30-day sprint the
 * default-divisor T5 requirement exceeds the sprint's entire reachable XP,
 * silently locking T5 hulls — and with them the Tesseract — all season.
 * (Found by the 2026-08-16 review; the derivation comment in
 * ship-catalog-defaults.ts predicted exactly this residual.)
 *
 * So: hull gates are recomputed from the `ship_tier` ladder gates in the
 * galaxy's own progression config, and drive gates from their
 * `minLadderLevel`/`ladderLevelGates` when the catalog carries them (legacy
 * stored rows do not — their absolutes stay verbatim, so pre-pinning live
 * seasons are untouched). The two gates on every door — catalog XP and
 * progression level — agree by construction on EVERY curve, not just the
 * shipped one.
 *
 * Pure; returns a new catalog. Callers decide when to apply it (the config
 * reader applies it only for `seasonPinned` galaxies).
 */
export function deriveCatalogGatesForCurve(
  catalog: ShipCatalog,
  progression: Pick<ProgressionConfig, "curve" | "gates" | "paragonXpStep">
): ShipCatalog {
  // Ceil, because tuned divisors are fractional (divisorForSeason truncates to
  // 3 decimals): the stored threshold must be an integer a player's integer XP
  // can equal. ceil(xpForLevel(L)) is exactly the least integer XP that sits
  // at level L, so "xp >= xpRequired" and "levelForXp(xp) >= L" stay one gate.
  const XP_AT = (level: number): number => Math.ceil(xpForLevel(level, progression.curve));
  // THE hull gate (hull-tier-gates.ts). T1–T5 derive only from a stored
  // ship_tier gate; T6 also from its shipped default (L85) when the config
  // carries a ship_tier ladder at all (live rows predate T6); T7 is the
  // Legend gate and derives on any capped curve.
  const tierGates = progression.gates.filter((g) => g.contentKind === "ship_tier");
  const tierGateXp = (tier: number): number | null => {
    if (tier >= 7) return hullTierGateXp(progression, tier);
    const stored = tierGates.some((g) => g.contentKey === String(tier));
    if (!stored && (tier <= 5 || tierGates.length === 0)) return null;
    return hullTierGateXp(progression, tier);
  };
  return {
    ...catalog,
    classes: catalog.classes.map((c) => {
      // Grant-only and unsold hulls keep xpRequired 0 — the ladder (epic
      // goals / not-for-sale) is their gate, and the validator enforces the 0.
      if (c.cost <= 0 || c.epic) return c;
      const xp = tierGateXp(c.tier);
      // No ship_tier gate for this tier in the config: keep the stored value
      // rather than collapsing the gate to level 1 — derivation must never
      // LOOSEN a catalog it cannot fully interpret.
      return xp === null ? c : { ...c, xpRequired: xp };
    }),
    drives: {
      ...catalog.drives,
      warp:
        catalog.drives.warp.minLadderLevel !== undefined
          ? { ...catalog.drives.warp, minXp: XP_AT(catalog.drives.warp.minLadderLevel) }
          : catalog.drives.warp,
      starnav:
        catalog.drives.starnav.ladderLevelGates !== undefined
          ? {
              ...catalog.drives.starnav,
              xpGates: catalog.drives.starnav.ladderLevelGates.map(XP_AT),
            }
          : catalog.drives.starnav,
    },
  };
}

export type PurchaseDenial = "XP_GATE" | "FACTION_LOCK" | "NOT_SOLD";

/** v1 canPlayerPurchaseShip: XP gate live, faction lock dormant until factions land. */
export function canPurchaseShip(
  shipClass: ShipClassRow,
  player: { xp: number; faction: string | null },
  factionsEnabled = false
): { ok: true } | { ok: false; reason: PurchaseDenial; message: string } {
  if (shipClass.cost <= 0) return { ok: false, reason: "NOT_SOLD", message: "That hull is not for sale" };
  if (player.xp < shipClass.xpRequired) {
    return { ok: false, reason: "XP_GATE", message: `Requires ${shipClass.xpRequired} XP` };
  }
  if (factionsEnabled && shipClass.factionLocked && shipClass.faction !== player.faction) {
    return { ok: false, reason: "FACTION_LOCK", message: `Requires ${shipClass.faction} allegiance` };
  }
  return { ok: true };
}

const RUNG_TIER_KEYS = { holds: "holdTier", shields: "shieldTier", fighters: "fighterTier", torps: "torpTier" } as const;

/**
 * Catalog value of the stat rungs bought on a hull (#396): every purchased
 * rung's UNDISCOUNTED ladder price — trade-in parity: {@link tradeInValue}
 * prices the hull off the catalog too, never off what a faction discount let
 * the owner pay.
 */
export function rungCatalogValue(shipClass: ShipClassRow, tech: ShipTech): number {
  let sum = 0;
  for (const stat of Object.keys(RUNG_TIER_KEYS) as Array<keyof typeof RUNG_TIER_KEYS>) {
    const bought = Math.max(0, Math.min(tech[RUNG_TIER_KEYS[stat]], UPGRADE_MAX_TIER));
    const ladder = upgradeLadder(shipClass, stat);
    for (let i = 0; i < bought; i++) sum += ladder[i]?.cost ?? 0;
  }
  return sum;
}

/** v1 SHIP_RESALE_RATE trade-in. */
export function tradeInValue(shipClass: ShipClassRow, resaleRate: number): number {
  return Math.floor(shipClass.cost * resaleRate);
}

// ---------------------------------------------------------------------------
// Hull swap: trade-in credit (#349) + drive refit (#350).
// ---------------------------------------------------------------------------

/** Default drive refit fee (#350): 10% of the moved drives' catalog value. */
export const DEFAULT_DRIVE_REFIT_RATE = 0.1;

export function driveRefitRateOf(catalog: Pick<ShipCatalog, "driveRefitRate">): number {
  return catalog.driveRefitRate ?? DEFAULT_DRIVE_REFIT_RATE;
}

export type DriveKey = "warp" | "tesseract" | "starnav";

/**
 * Catalog (undiscounted) price of ONE drive step — installing at level 1, or
 * upgrading to `level`. THE one copy of the drive price ladder: the shipyard's
 * next-step quote, installDrive's charge and a drive's refit value all read it.
 */
export function driveStepCost(drives: ShipCatalog["drives"], drive: DriveKey, level: number): number {
  if (drive === "tesseract") return drives.tesseract.installCost;
  const d = drive === "warp" ? drives.warp : drives.starnav;
  return level <= 1 ? d.installCost : level * d.upgradeCostPerLevel;
}

/**
 * Catalog (undiscounted) costs from `fromLevel` (exclusive; 0 = not installed)
 * through `toLevel` (inclusive). Multi-level drive jump (#587).
 * Tesseract is install-only (toLevel must be 1).
 */
export function driveCostsThrough(
  drives: ShipCatalog["drives"],
  drive: DriveKey,
  fromLevel: number,
  toLevel: number
): { steps: Array<{ level: number; cost: number }>; totalCost: number } {
  if (drive === "tesseract") {
    if (fromLevel >= 1 || toLevel !== 1) return { steps: [], totalCost: 0 };
    const cost = driveStepCost(drives, drive, 1);
    return { steps: [{ level: 1, cost }], totalCost: cost };
  }
  if (!Number.isInteger(fromLevel) || !Number.isInteger(toLevel) || toLevel <= fromLevel || fromLevel < 0) {
    return { steps: [], totalCost: 0 };
  }
  const steps: Array<{ level: number; cost: number }> = [];
  let totalCost = 0;
  for (let level = Math.max(1, fromLevel + 1); level <= toLevel; level++) {
    const cost = driveStepCost(drives, drive, level);
    steps.push({ level, cost });
    totalCost += cost;
  }
  return { steps, totalCost };
}

/** Catalog value of a drive installed at `level`: every step it took to get there. */
export function driveValue(drives: ShipCatalog["drives"], drive: DriveKey, level: number): number {
  let sum = 0;
  for (let l = 1; l <= (drive === "tesseract" ? 1 : level); l++) sum += driveStepCost(drives, drive, l);
  return sum;
}

/**
 * Catalog (undiscounted) costs to buy rungs from `fromTier` (exclusive) through
 * `toTier` (inclusive). Multi-rung shipyard jump (#587).
 */
export function upgradeCostsThrough(
  shipClass: ShipClassRow,
  stat: CatalogStat,
  fromTier: number,
  toTier: number
): { steps: UpgradeTierQuote[]; totalCost: number; totalGain: number } {
  if (!Number.isInteger(fromTier) || !Number.isInteger(toTier) || toTier <= fromTier || fromTier < 0) {
    return { steps: [], totalCost: 0, totalGain: 0 };
  }
  const ladder = upgradeLadder(shipClass, stat);
  const steps: UpgradeTierQuote[] = [];
  let totalCost = 0;
  let totalGain = 0;
  for (let tier = fromTier + 1; tier <= toTier; tier++) {
    const quote = ladder[tier - 1];
    if (!quote) break;
    steps.push(quote);
    totalCost += quote.cost;
    totalGain += quote.gain;
  }
  return { steps, totalCost, totalGain };
}

/** The drives fitted to a ship, with their installed level (tesseract = 1). */
export function installedDrives(tech: ShipTech): Array<{ drive: DriveKey; level: number }> {
  const out: Array<{ drive: DriveKey; level: number }> = [];
  if (tech.warpDrive.installed) out.push({ drive: "warp", level: Math.max(1, tech.warpDrive.level) });
  if (tech.tesseract.installed) out.push({ drive: "tesseract", level: 1 });
  if (tech.starNav.installed) out.push({ drive: "starnav", level: Math.max(1, tech.starNav.level) });
  return out;
}

/**
 * Whether a hull can mount a drive — the same hull-tier gate installDrive
 * enforces (warp minHullTier = T2+, tesseract minHullTier = T5+, so T6/T7
 * mount both). StarNav has no hull gate. No
 * drive has a per-hull LEVEL cap, so a mountable drive always moves whole.
 */
export function driveMountableOn(drives: ShipCatalog["drives"], drive: DriveKey, shipClass: ShipClassRow): boolean {
  if (drive === "warp") return shipClass.tier >= drives.warp.minHullTier;
  if (drive === "tesseract") return shipClass.tier >= drives.tesseract.minHullTier;
  return true;
}

export type HullSwapKeptReason =
  /** The player asked to keep the old hull. */
  | "requested"
  /** The old hull has no trade-in value (starter scout, epic grant) — never scrapped for nothing. */
  | "no_trade_in_value"
  /** A fitted drive cannot mount on the new hull — it stays aboard the old hull instead of being destroyed. */
  | "drive_wont_fit";

export interface HullSwapQuote {
  /** The new hull's price at this yard (faction service discount included). */
  sticker: number;
  /** Credit for the old hull, applied only when it is traded in (else 0). */
  tradeInCredit: number;
  /** What the old hull would fetch if traded in (shown even when it is kept). */
  tradeInValue: number;
  /** Refit fee for the drives that move (service discount included). */
  refitFee: number;
  /**
   * #396 (next season): refund for the stat rungs bought on the old hull,
   * applied only when it is traded in (else 0). 0 on galaxies without the rule.
   */
  rungRefund: number;
  /** What the old hull's rungs would refund if traded in (shown even when kept). */
  rungRefundValue: number;
  /** sticker − tradeInCredit − rungRefund + refitFee. Negative = the yard pays out the difference. */
  netCost: number;
  /** Whether a current hull exists to trade in at all. */
  hasOldHull: boolean;
  /** True = the old hull goes to the garage; false = it is traded in. */
  oldHullKept: boolean;
  keptReason: HullSwapKeptReason | null;
  /** Every fitted drive: moves for `fee`, or stays aboard the old hull. */
  drives: Array<{ drive: DriveKey; level: number; value: number; transfers: boolean; fee: number }>;
  /** Cargo aboard vs the new hull's capacity. */
  cargo: { volume: number; capacity: number; fits: boolean };
  /** Non-null = the purchase is refused with this message (cargo can't follow a traded-in hull). */
  blocked: string | null;
}

/**
 * THE hull-swap quote (#349 trade-in + #350 drive refit). Pure: the shipyard
 * shows it before purchase and buyShip charges exactly it.
 *
 * - Trade-in credits the old hull's {@link tradeInValue} (resaleRate × catalog
 *   cost — undiscounted, sellShip parity) against the sticker; the old hull is
 *   SOLD unless kept. It is kept regardless when it is worth nothing (starter,
 *   epic) or carries a drive the new hull can't mount (the drive stays aboard;
 *   nothing is destroyed and nothing new is minted).
 * - Drives the new hull can mount MOVE for refitRate × catalog value × the
 *   yard's service multiplier, rounded per drive.
 * - Cargo: a traded-in hull must hand over everything (else blocked); a kept
 *   hull keeps whatever doesn't fit aboard.
 */
export function quoteHullSwap(input: {
  catalog: ShipCatalog;
  newClass: ShipClassRow;
  sticker: number;
  serviceMultiplier: number;
  old: { shipClass: ShipClassRow | null; tech: ShipTech } | null;
  cargoVolume: number;
  keepOldHull: boolean;
  /** #396 rung refund fraction (galaxy hull_economy rule). Absent/0 = none (legacy). */
  rungRefundRate?: number;
}): HullSwapQuote {
  const { catalog, newClass, sticker, serviceMultiplier, old } = input;
  const rate = driveRefitRateOf(catalog);
  const capacity = effectiveHoldsOf(newClass, { holds: newClass.baseStats.holds, upgrades: {} });
  const cargo = { volume: input.cargoVolume, capacity, fits: input.cargoVolume <= capacity };
  const drives = (old ? installedDrives(old.tech) : []).map(({ drive, level }) => {
    const value = driveValue(catalog.drives, drive, level);
    const transfers = driveMountableOn(catalog.drives, drive, newClass);
    return { drive, level, value, transfers, fee: transfers ? Math.round(value * rate * serviceMultiplier) : 0 };
  });
  const refitFee = drives.reduce((s, d) => s + d.fee, 0);
  const value = old?.shipClass ? tradeInValue(old.shipClass, catalog.resaleRate) : 0;
  const keptReason: HullSwapKeptReason | null = !old
    ? null
    : input.keepOldHull
      ? "requested"
      : value <= 0
        ? "no_trade_in_value"
        : drives.some((d) => !d.transfers)
          ? "drive_wont_fit"
          : null;
  const oldHullKept = !!old && keptReason !== null;
  const tradeInCredit = old && !oldHullKept ? value : 0;
  const refundRate = input.rungRefundRate ?? 0;
  const rungRefundValue =
    refundRate > 0 && old?.shipClass ? Math.floor(rungCatalogValue(old.shipClass, old.tech) * refundRate) : 0;
  const rungRefund = old && !oldHullKept ? rungRefundValue : 0;
  const blocked =
    old && !oldHullKept && !cargo.fits
      ? `Your cargo fills ${cargo.volume} holds but the new hull carries ${cargo.capacity} — sell or jettison cargo, or keep your old hull`
      : null;
  return {
    sticker,
    tradeInCredit,
    tradeInValue: value,
    refitFee,
    rungRefund,
    rungRefundValue,
    netCost: sticker - tradeInCredit - rungRefund + refitFee,
    hasOldHull: !!old,
    oldHullKept,
    keptReason,
    drives,
    cargo,
    blocked,
  };
}

/**
 * Cargo transfer on hull change (v1 purchaseV1 #897): proportional scale-down
 * when the new hold volume can't fit everything; returns per-lot kept units.
 */
export function transferCargo(
  lots: Array<{ commodity: string; units: number; volumePerUnit: number }>,
  newHolds: number
): { kept: Array<{ commodity: string; units: number }>; lostUnits: number } {
  const totalVolume = lots.reduce((sum, l) => sum + l.units * l.volumePerUnit, 0);
  if (totalVolume <= newHolds) {
    return { kept: lots.map((l) => ({ commodity: l.commodity, units: l.units })), lostUnits: 0 };
  }
  const ratio = newHolds / totalVolume;
  const kept = lots.map((l) => ({ commodity: l.commodity, units: Math.floor(l.units * ratio) }));
  const lostUnits = lots.reduce((sum, l, i) => sum + (l.units - kept[i]!.units), 0);
  return { kept: kept.filter((l) => l.units > 0), lostUnits };
}

/**
 * Port repair bill (v1 port/repairV1 + hull spec §7): per-missing-unit,
 * floored at minCost. SHIELDS + HULL ONLY (2026-08-04 balance ruling) —
 * repair is damage control; munitions are bought back at ship.restock, which
 * a "repair to full" was quietly making dead code. (The unused
 * perFighter/perTorp repair rates were dropped from the catalog 2026-10-08.)
 */
export function repairCost(
  ship: { shields: number; hull: number },
  maxStats: { shields: number; hull: number },
  rates: ShipCatalog["repair"]
): number {
  const missing =
    Math.max(0, maxStats.shields - ship.shields) * rates.perShield +
    Math.max(0, maxStats.hull - ship.hull) * rates.perHull;
  return missing === 0 ? 0 : Math.max(rates.minCost, missing);
}

/**
 * Level-valued abilities carry a small positive integer (effective StarNav /
 * scan levels), not a percentage fraction — validated as an integer in
 * [1, 5] (StarNav's own ceiling) instead of (0, 1].
 */
const LEVEL_VALUED_ABILITIES: ReadonlySet<ShipAbility["type"]> = new Set([
  "sensor_edge",
  "council_writ",
  "sensor_mastery",
  "warrant_tracking",
]);

/** Catalog validation (shape + tier-ladder sanity); empty = valid. */
export function validateShipCatalog(catalog: ShipCatalog): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  for (const c of catalog.classes) {
    if (keys.has(c.key)) errors.push(`ship_classes: duplicate key ${c.key}`);
    keys.add(c.key);
    if (c.cost > 0 && c.xpRequired < 0) errors.push(`${c.key}: negative xpRequired`);
    if (!Number.isInteger(c.tier) || c.tier < 1 || c.tier > HULL_MAX_TIER) errors.push(`${c.key}: tier must be an integer in [1, ${HULL_MAX_TIER}]`);
    // Hull spec §2.1: a 0-hull class would spawn pre-destroyed.
    if (c.baseStats.hull < 1) errors.push(`${c.key}: hull must be >= 1`);
    for (const stat of ["holds", "shields", "fighters", "torps", "hull"] as const) {
      if (c.baseStats[stat] < 0) errors.push(`${c.key}: negative base ${stat}`);
      const ladder = upgradeLadder(c, stat);
      const total = ladder.reduce((a, t) => a + t.gain, 0);
      if (total !== Math.floor(c.baseStats[stat] * c.upgradeCaps[stat])) {
        errors.push(`${c.key}/${stat}: tier gains ${total} != floor(base × cap)`);
      }
    }
    // Signature abilities are T3+ (T3 modest, T4 stronger, T5 flagship) — but
    // remain optional data: v1's federation_galleon T5 never carried one.
    if (c.specialAbility) {
      if (c.tier < 3) errors.push(`${c.key}: specialAbility on a sub-tier-3 hull (signature abilities are T3+)`);
      if (LEVEL_VALUED_ABILITIES.has(c.specialAbility.type)) {
        if (!Number.isInteger(c.specialAbility.value) || c.specialAbility.value < 1 || c.specialAbility.value > 5) {
          errors.push(`${c.key}: specialAbility value must be an integer in [1, 5]`);
        }
      } else if (!(c.specialAbility.value > 0 && c.specialAbility.value <= 1)) {
        errors.push(`${c.key}: specialAbility value must be in (0, 1]`);
      }
      if (!c.specialAbility.description) errors.push(`${c.key}: specialAbility needs a description`);
    }
    // Factions spec §6: only faction-line hulls may demand allegiance.
    if (c.factionLocked && c.faction === null) errors.push(`${c.key}: factionLocked on a neutral-spine hull`);
    // Epic hulls (2026-07-15): earn-only — never priced, never XP-gated,
    // never in ANY starport's stock list (the ladders are the gates).
    if (c.epic) {
      if (c.cost !== 0) errors.push(`${c.key}: epic hulls must cost 0 (grant-only)`);
      if (c.xpRequired !== 0) errors.push(`${c.key}: epic hulls must have xpRequired 0 (the ladder is the gate)`);
      for (const [archetype, entry] of Object.entries(catalog.soldAt)) {
        if (hullStockedAt(entry, c)) errors.push(`${c.key}: epic hull stocked at ${archetype} — epic hulls are never sold`);
      }
    }
    // Epic ascension (#383): an ascended row names a real epic commission row
    // below it — the family is what ownership, re-commission and the
    // ascension sweep all key on.
    if (c.epicFamily !== undefined) {
      const root = catalog.classes.find((r) => r.key === c.epicFamily);
      if (!c.epic) errors.push(`${c.key}: epicFamily on a non-epic hull`);
      if (!root || !root.epic || root.epicFamily !== undefined) {
        errors.push(`${c.key}: epicFamily ${c.epicFamily} is not an epic commission hull`);
      } else if (root.tier >= c.tier) {
        errors.push(`${c.key}: an ascended epic row must sit above its commission tier`);
      }
    }
  }
  for (const [archetype, entry] of Object.entries(catalog.soldAt)) {
    if (typeof entry === "string") {
      if (entry !== "Federation" && entry !== "Pirate") errors.push(`soldAt ${archetype}: unknown faction ${entry}`);
      continue;
    }
    if (!Array.isArray(entry.lines) || entry.lines.length === 0) {
      errors.push(`soldAt ${archetype}: lines must be a non-empty array`);
      continue;
    }
    for (const line of entry.lines) {
      if (line.faction !== "Federation" && line.faction !== "Pirate" && line.faction !== "Neutral") {
        errors.push(`soldAt ${archetype}: unknown faction ${line.faction}`);
      }
      if (!Array.isArray(line.roles) || line.roles.length === 0) {
        errors.push(`soldAt ${archetype}: line roles must be a non-empty array`);
        continue;
      }
      for (const role of line.roles) {
        if (!catalog.classes.some((c) => lineMatchesFaction(line, c.faction) && c.role === role && c.cost > 0)) {
          errors.push(`soldAt ${archetype}: no purchasable ${line.faction} hulls with role ${role}`);
        }
      }
    }
  }
  // StarNav: one XP gate per level. A short ladder would leave levels with
  // no gate (the runtime also fails closed on a missing gate).
  const starnav = catalog.drives?.starnav;
  if (starnav) {
    if (!Number.isInteger(starnav.maxLevel) || starnav.maxLevel < 1) errors.push("drives.starnav.maxLevel must be an integer >= 1");
    if (!Array.isArray(starnav.xpGates) || starnav.xpGates.length < starnav.maxLevel) {
      errors.push(`drives.starnav.xpGates must carry a gate for every level (need ${starnav.maxLevel})`);
    }
    if (starnav.ladderLevelGates !== undefined && starnav.ladderLevelGates.length < starnav.maxLevel) {
      errors.push(`drives.starnav.ladderLevelGates must carry a gate for every level (need ${starnav.maxLevel})`);
    }
  }
  if (catalog.resaleRate <= 0 || catalog.resaleRate >= 1) errors.push("resaleRate must be in (0, 1)");
  if (catalog.driveRefitRate !== undefined && !(catalog.driveRefitRate >= 0 && catalog.driveRefitRate < 1)) {
    errors.push("driveRefitRate must be in [0, 1)");
  }
  if (!(catalog.restock?.perFighter >= 1)) errors.push("restock.perFighter must be >= 1");
  if (!(catalog.restock?.perTorp >= 1)) errors.push("restock.perTorp must be >= 1");
  return errors;
}
