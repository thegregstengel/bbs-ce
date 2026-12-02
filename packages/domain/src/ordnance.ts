/**
 * Unified ordnance — conflict spec §4. ONE catalog row per type carries every
 * number (v1 scattered mine damage across three tables; that class dies here).
 * All rolls take injected RNG.
 *
 * Deployable sector fighters are retired: fighters belong to planet garrisons
 * only; sectors get mines. Nothing in the catalog fires on entry except
 * entry-trigger mines. Remaining stacks (sentries, turrets, buoys, cloak
 * fields) are passive area presence: visible on scans and killable via the
 * deliberate ordnance attack.
 *
 * The reasoning behind that ruling — and why planet "sector defense" is not
 * coming back — lives in docs/specs/planet-sector-defense-spec--v0.1--
 * 2026-08-04.md (§5 REJECTED, §7 ACCEPTED). §7 (planetary minelaying) funds
 * ORDINARY catalog mines out of a planet garrison: it adds no deployable
 * kind and no second entry-damage path — applyEntryTriggers stays the only
 * one.
 */

import { applyDamageWithHullSpill, type HullSpillResult } from "./combat/damage.js";

/**
 * No price here: deployables are bought at starport Supply as items-catalog
 * items (ORDNANCE_ITEM_KEYS in items.ts — THE price authority) and deploys
 * consume inventory. The legacy `cost` field was dropped 2026-10-08; stored
 * rows still carrying it load fine (the key is ignored).
 */
export interface OrdnanceRow {
  key: string;
  name: string;
  volume: number;
  /** Sector TOTAL across every owner (the ceiling deploys are checked against). */
  sectorCap: number;
  /** Galaxy-wide per-player total. */
  playerCap: number;
  /**
   * Planet-owner bonus (ruling 2026-09-22): when the DEPLOYING player owns a
   * planet in the sector, their deploy is checked against sectorCap + this
   * (the sector-total ceiling rises for that owner's deploys only — everyone
   * else still stops at sectorCap). Optional so pre-knob stored configs keep
   * validating; read it through effectiveSectorCap().
   */
  ownedPlanetSectorBonus?: number;
  attack: number;
  defense: number;
  /** Per-day compounding decay (0 = none; cloak fields use expiryHours instead). */
  decayPerDay: number;
  expiryHours: number | null;
  /** Entry-trigger behavior (mines). */
  entryTrigger: boolean;
}

export interface OrdnanceCatalog {
  types: OrdnanceRow[];
  /** Mine entry roll: per-mine chance, max triggers per entry, damage = attack × [min,max]. */
  mineTriggerChance: number;
  mineTriggerCap: number;
  mineDamageRollMin: number;
  mineDamageRollMax: number;
  /** Deliberate-attack win swing (v1: ±0.20, clamped [0.05, 0.95]). */
  attackSwing: number;
  /** Regions where nothing may be deployed (spec §4 no-deploy zones). */
  noDeployRegions: string[];
  /**
   * Minimum StarNav level whose scans report deployables (kind + quantity,
   * ownership hidden). Optional so pre-knob galaxy overrides keep loading;
   * read it through deployableDetectionLevel().
   */
  starnavDeployableDetectionLevel?: number;
  /**
   * #370 "mines bite": the per-entry trigger cap scales with the hostile
   * stack in the sector — clamp(ceil(stack / minesPerTrigger),
   * mineTriggerCap, maxTriggers). ABSENT = the legacy flat `mineTriggerCap`
   * (a stored pre-#370 row keeps today's behaviour until the console paste
   * turns the bite on — read it through mineTriggerCapFor()).
   */
  mineTriggerScaling?: MineTriggerScaling;
  /**
   * #370 new-player survival floor: a ship whose hull TIER is <= this cannot
   * be destroyed by a single minefield entry — the hit leaves it at 1 hull
   * (shields gone, limping to a port). A ship already AT 1 hull has no floor
   * left, so the next entry kills: the floor buys one escape, not immunity.
   * 0 disables. Optional — absent falls back to
   * DEFAULT_MINE_SURVIVAL_FLOOR_MAX_TIER (it only ever removes damage).
   */
  mineSurvivalFloorMaxTier?: number;
  /** #371 Patrol-line minesweeping knobs. Optional — absent = DEFAULT_MINE_SWEEP. */
  mineSweep?: MineSweepConfig;
}

export interface MineTriggerScaling {
  /** One trigger of headroom per this many hostile mines in the sector. */
  minesPerTrigger: number;
  /** Hard ceiling on triggers per entry, however deep the field. */
  maxTriggers: number;
}

export interface MineSweepConfig {
  /** Minimum hull tier on the Federation patrol line that may sweep. */
  minTier: number;
  /** Torpedoes spent per mine cleared (deterministic — no roll). */
  torpsPerMine: number;
}

/**
 * #370 defaults. The issue's first guess was ceil(stack/50) max 10, but the
 * sector TOTAL is capped at 100 mines (150 for a planet owner) — /50 would
 * top out at 3 triggers, i.e. a nerf for every field under 150. /10 puts a
 * full 100-mine sector at the 10-trigger ceiling; fields under 30 keep the
 * legacy floor of `mineTriggerCap` (3), so nothing bites less than today.
 */
export const DEFAULT_MINE_TRIGGER_SCALING: MineTriggerScaling = { minesPerTrigger: 10, maxTriggers: 10 };
/** T1 hulls (the starter scout + the bought T1 lines) survive one entry. */
export const DEFAULT_MINE_SURVIVAL_FLOOR_MAX_TIER = 1;
/** #371: Patrol-line T3+ sweep one mine per torpedo. */
export const DEFAULT_MINE_SWEEP: MineSweepConfig = { minTier: 3, torpsPerMine: 1 };

/**
 * THE per-entry trigger cap for a hostile stack of `stack` mines. Without a
 * scaling block it is the legacy flat cap.
 */
export function mineTriggerCapFor(catalog: OrdnanceCatalog, stack: number): number {
  const scaling = catalog.mineTriggerScaling;
  if (!scaling) return catalog.mineTriggerCap;
  const scaled = Math.ceil(Math.max(0, stack) / scaling.minesPerTrigger);
  return Math.min(scaling.maxTriggers, Math.max(catalog.mineTriggerCap, scaled));
}

export function mineSurvivalFloorMaxTier(catalog: OrdnanceCatalog): number {
  return catalog.mineSurvivalFloorMaxTier ?? DEFAULT_MINE_SURVIVAL_FLOOR_MAX_TIER;
}

export function mineSweepConfig(catalog: OrdnanceCatalog): MineSweepConfig {
  return catalog.mineSweep ?? DEFAULT_MINE_SWEEP;
}

/** Scans below this StarNav level see sectors/hazards only — no deployables. */
export const DEFAULT_DEPLOYABLE_DETECTION_LEVEL = 2;

export function deployableDetectionLevel(catalog: OrdnanceCatalog): number {
  return catalog.starnavDeployableDetectionLevel ?? DEFAULT_DEPLOYABLE_DETECTION_LEVEL;
}

/** Launch values — the spec §4 table, sector fighters removed (2026-07-14). */
export const DEFAULT_ORDNANCE_CATALOG: OrdnanceCatalog = {
  types: [
    // playerCap 50 → 500 + 50-mine owned-planet sector bonus (ruling 2026-09-22).
    { key: "mines", name: "Mines", volume: 2, sectorCap: 100, playerCap: 500, ownedPlanetSectorBonus: 50, attack: 8, defense: 0, decayPerDay: 0.02, expiryHours: null, entryTrigger: true },
    { key: "sentry_drones", name: "Sentry Drones", volume: 8, sectorCap: 50, playerCap: 20, attack: 5, defense: 3, decayPerDay: 0.03, expiryHours: null, entryTrigger: false },
    { key: "turrets", name: "Turrets", volume: 15, sectorCap: 20, playerCap: 8, attack: 12, defense: 2, decayPerDay: 0.03, expiryHours: null, entryTrigger: false },
    { key: "sensor_buoys", name: "Sensor Buoys", volume: 3, sectorCap: 10, playerCap: 5, attack: 0, defense: 1, decayPerDay: 0.01, expiryHours: null, entryTrigger: false },
    { key: "cloak_fields", name: "Cloak Fields", volume: 10, sectorCap: 1, playerCap: 2, attack: 0, defense: 0, decayPerDay: 0, expiryHours: 48, entryTrigger: false },
  ],
  mineTriggerChance: 0.6,
  mineTriggerCap: 3,
  mineDamageRollMin: 4,
  mineDamageRollMax: 6,
  attackSwing: 0.2,
  noDeployRegions: ["fed_core", "fed_space"],
  starnavDeployableDetectionLevel: DEFAULT_DEPLOYABLE_DETECTION_LEVEL,
  mineTriggerScaling: DEFAULT_MINE_TRIGGER_SCALING,
  mineSurvivalFloorMaxTier: DEFAULT_MINE_SURVIVAL_FLOOR_MAX_TIER,
  mineSweep: DEFAULT_MINE_SWEEP,
};

export function validateOrdnanceCatalog(catalog: OrdnanceCatalog): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  for (const t of catalog.types) {
    if (keys.has(t.key)) errors.push(`ordnance: duplicate key ${t.key}`);
    keys.add(t.key);
    if (t.sectorCap < 1 || t.playerCap < 1) errors.push(`ordnance ${t.key}: bad caps`);
    if (t.decayPerDay < 0 || t.decayPerDay >= 1) errors.push(`ordnance ${t.key}: decayPerDay must be in [0, 1)`);
    const bonus = t.ownedPlanetSectorBonus;
    if (bonus !== undefined && (!Number.isInteger(bonus) || bonus < 0)) {
      errors.push(`ordnance ${t.key}: ownedPlanetSectorBonus must be a non-negative integer`);
    }
  }
  if (catalog.mineTriggerChance <= 0 || catalog.mineTriggerChance > 1) errors.push("ordnance: bad mineTriggerChance");
  if (catalog.mineDamageRollMin > catalog.mineDamageRollMax) errors.push("ordnance: mine damage roll inverted");
  const detection = catalog.starnavDeployableDetectionLevel;
  if (detection !== undefined && (!Number.isInteger(detection) || detection < 0 || detection > 10)) {
    errors.push("ordnance: starnavDeployableDetectionLevel must be an integer in [0, 10]");
  }
  // #370/#371 knobs — all optional, so a stored pre-knob row still validates.
  const scaling = catalog.mineTriggerScaling;
  if (scaling !== undefined) {
    if (!Number.isInteger(scaling.minesPerTrigger) || scaling.minesPerTrigger < 1) {
      errors.push("ordnance: mineTriggerScaling.minesPerTrigger must be a positive integer");
    }
    if (!Number.isInteger(scaling.maxTriggers) || scaling.maxTriggers < catalog.mineTriggerCap || scaling.maxTriggers > 100) {
      errors.push("ordnance: mineTriggerScaling.maxTriggers must be an integer in [mineTriggerCap, 100]");
    }
  }
  const floor = catalog.mineSurvivalFloorMaxTier;
  if (floor !== undefined && (!Number.isInteger(floor) || floor < 0 || floor > 5)) {
    errors.push("ordnance: mineSurvivalFloorMaxTier must be an integer in [0, 5]");
  }
  const sweep = catalog.mineSweep;
  if (sweep !== undefined) {
    if (!Number.isInteger(sweep.minTier) || sweep.minTier < 1 || sweep.minTier > 5) {
      errors.push("ordnance: mineSweep.minTier must be an integer in [1, 5]");
    }
    if (!Number.isInteger(sweep.torpsPerMine) || sweep.torpsPerMine < 1) {
      errors.push("ordnance: mineSweep.torpsPerMine must be a positive integer");
    }
  }
  return errors;
}

/** THE sector ceiling for one deployer: sectorCap, + the bonus when they own a planet there. */
export function effectiveSectorCap(row: OrdnanceRow, ownsPlanetInSector: boolean): number {
  return row.sectorCap + (ownsPlanetInSector ? Math.max(0, row.ownedPlanetSectorBonus ?? 0) : 0);
}

export interface DeployHeadroom {
  sectorCap: number;
  playerCap: number;
  sectorDeployed: number;
  playerDeployed: number;
  /** Units this player may still deploy here: min of both remaining ceilings, ≥ 0. */
  remaining: number;
}

/** How much of `row` this player may still deploy in this sector — the one copy the deploy path and the UI share. */
export function deployHeadroom(
  row: OrdnanceRow,
  input: { sectorDeployed: number; playerDeployed: number; ownsPlanetInSector: boolean }
): DeployHeadroom {
  const sectorCap = effectiveSectorCap(row, input.ownsPlanetInSector);
  return {
    sectorCap,
    playerCap: row.playerCap,
    sectorDeployed: input.sectorDeployed,
    playerDeployed: input.playerDeployed,
    remaining: Math.max(0, Math.min(sectorCap - input.sectorDeployed, row.playerCap - input.playerDeployed)),
  };
}

// ---------------------------------------------------------------------------
// Decay projection (spec §4 daily compounding) — ONE step function
// ---------------------------------------------------------------------------

/**
 * THE decay step: what the daily job does to one stack in one day. Both the
 * job (@bbs/jobs runOrdnanceDecay) and the client-facing preview call this —
 * a second copy is how a projection starts lying about the shrinkage.
 *
 * Floor-compounding means a stack always loses at least one unit a day once
 * it is decaying at all, so it strictly decreases and always reaches zero.
 */
export function decayOrdnanceStep(quantity: number, decayPerDay: number): number {
  if (!(decayPerDay > 0) || quantity <= 0) return Math.max(0, quantity);
  return Math.floor(quantity * (1 - decayPerDay));
}

export interface OrdnanceDecayPoint {
  /** Days from now (1-based). */
  day: number;
  quantity: number;
}

/**
 * Day-by-day projection of a deployed stack under the daily decay job.
 * Stops early once the stack is gone; empty array when nothing decays.
 */
export function projectOrdnanceDecay(quantity: number, decayPerDay: number, days: number[]): OrdnanceDecayPoint[] {
  if (!(decayPerDay > 0) || quantity <= 0) return [];
  const horizon = Math.max(0, ...days);
  const points: OrdnanceDecayPoint[] = [];
  const wanted = new Set(days.filter((d) => d >= 1));
  let q = quantity;
  for (let day = 1; day <= horizon; day++) {
    q = decayOrdnanceStep(q, decayPerDay);
    if (wanted.has(day)) points.push({ day, quantity: q });
    if (q <= 0) break;
  }
  return points;
}

/** Search bound for daysToEmpty — a season is far shorter than this. */
export const ORDNANCE_DECAY_MAX_PROJECTION_DAYS = 400;

/**
 * Days until the daily job floors this stack to nothing. Null when the stack
 * does not decay (cloak fields expire on a clock instead) or when the answer
 * lies past the projection bound.
 */
export function ordnanceDecayDaysToEmpty(
  quantity: number,
  decayPerDay: number,
  maxDays = ORDNANCE_DECAY_MAX_PROJECTION_DAYS
): number | null {
  if (!(decayPerDay > 0) || quantity <= 0) return null;
  let q = quantity;
  for (let day = 1; day <= maxDays; day++) {
    q = decayOrdnanceStep(q, decayPerDay);
    if (q <= 0) return day;
  }
  return null;
}

export interface MineFieldState {
  /** Mines eligible to fire (enemy, non-exempt). */
  count: number;
  attack: number;
}

export interface MineTriggerResult {
  triggered: number;
  minesConsumed: number;
  damage: number;
}

/**
 * Entry mines (spec §4): per-mine roll, capped triggers, damage = atk ×
 * [min,max] each. The cap is mineTriggerCapFor(stack) — flat on a legacy
 * row, scaled with the field once `mineTriggerScaling` is set (#370).
 */
export function rollMineTriggers(
  field: MineFieldState,
  catalog: OrdnanceCatalog,
  rng: () => number
): MineTriggerResult {
  const cap = mineTriggerCapFor(catalog, field.count);
  let triggered = 0;
  for (let i = 0; i < field.count && triggered < cap; i++) {
    if (rng() < catalog.mineTriggerChance) triggered++;
  }
  let damage = 0;
  for (let i = 0; i < triggered; i++) {
    const roll = catalog.mineDamageRollMin + rng() * (catalog.mineDamageRollMax - catalog.mineDamageRollMin);
    damage += Math.round(field.attack * roll);
  }
  return { triggered, minesConsumed: triggered, damage };
}

/**
 * The un-swung power ratio behind a deliberate ordnance attack. Split out so
 * the pre-attack PREVIEW can quote honest odds (and the same clamp) without
 * burning an RNG draw the real roll would need.
 */
export function ordnanceAttackBaseWinChance(playerPower: number, ordnancePower: number): number {
  const base = playerPower / Math.max(1, playerPower + ordnancePower);
  return Math.max(0.05, Math.min(0.95, base));
}

/** Deliberate ordnance attack (v1 attackDeployablesV1): swung ratio, clamped. */
export function ordnanceAttackWinChance(
  playerPower: number,
  ordnancePower: number,
  catalog: OrdnanceCatalog,
  rng: () => number
): number {
  const base = playerPower / Math.max(1, playerPower + ordnancePower);
  const swing = (rng() * 2 - 1) * catalog.attackSwing;
  return Math.max(0.05, Math.min(0.95, base + swing));
}

/**
 * Combat weight of a hostile ordnance field: Σ count × (attack + defense).
 * The repo's attack path and its preview both read THIS — a second copy is
 * how a preview starts lying about the odds.
 */
export function ordnancePower(stacks: Array<{ kind: string; quantity: number }>, catalog: OrdnanceCatalog): number {
  return stacks.reduce((sum, s) => {
    const t = catalog.types.find((row) => row.key === s.kind);
    return sum + s.quantity * ((t?.attack ?? 0) + (t?.defense ?? 0));
  }, 0);
}

/** Ship-side combat weight for the ordnance duel (fighters ×2 + torps ×5). */
export function shipOrdnancePower(ship: { fighters: number; torps: number }): number {
  return ship.fighters * 2 + ship.torps * 5;
}

// ---------------------------------------------------------------------------
// #370 survival floor + #371 sweeping
// ---------------------------------------------------------------------------

export interface MineDamageResult extends HullSpillResult {
  /** The survival floor caught a hit that would have destroyed the ship. */
  floored: boolean;
}

/**
 * Mine damage through THE spill primitive, plus the new-player floor: a
 * hull at tier <= mineSurvivalFloorMaxTier that would die to this entry is
 * left at 1 hull instead — unless it was already at 1 (one escape, never
 * immunity). Unknown tier (class missing from the catalog) gets no floor.
 *
 * Why a floor and not a tier-scaled trigger cap: one mine averages 40
 * damage and the SS Starter carries 15 shields + 40 hull, so TWO mines
 * already kill it — a tier-scaled cap that protected starters would have to
 * be 1, which would also defang mines against every T1 hull. The floor keeps
 * the bite for everyone (the field still strips shields and hull and still
 * spends its mines) while guaranteeing a fresh captain limps out once.
 */
export function applyMineDamage(
  ship: { shields: number; hull: number },
  damage: number,
  victimTier: number | null,
  catalog: OrdnanceCatalog
): MineDamageResult {
  const applied = applyDamageWithHullSpill(ship, damage);
  const floorTier = mineSurvivalFloorMaxTier(catalog);
  if (applied.destroyed && victimTier !== null && victimTier <= floorTier && ship.hull > 1) {
    return { ...applied, hull: 1, hullLoss: ship.hull - 1, destroyed: false, floored: true };
  }
  return { ...applied, floored: false };
}

/** Patrol line = Federation faction, `patrol` role (incl. the FSS Writ epic), tier >= mineSweep.minTier. */
export function canSweepMines(
  shipClass: { faction: string | null; role: string; tier: number } | null | undefined,
  catalog: OrdnanceCatalog
): boolean {
  if (!shipClass) return false;
  return shipClass.faction === "Federation" && shipClass.role === "patrol" && shipClass.tier >= mineSweepConfig(catalog).minTier;
}

/** How many hostile mines one sweep clears: bounded by the field, the torpedoes aboard, and the ask. */
export function sweepableMines(
  input: { hostileMines: number; torps: number; requested?: number | undefined },
  catalog: OrdnanceCatalog
): number {
  const byTorps = Math.floor(Math.max(0, input.torps) / mineSweepConfig(catalog).torpsPerMine);
  const ask = input.requested ?? Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(input.hostileMines, byTorps, ask));
}

// Ship damage application lives in combat/damage.ts (applyDamageWithHullSpill)
// — hull spec §3.1: one primitive for combat, mines, hazards, and sieges.
