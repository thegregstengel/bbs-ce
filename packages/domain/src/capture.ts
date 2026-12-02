/**
 * Port capture-and-hold — conflict spec §3. Siege math is the v1 siegeCombat
 * module (extracted #810) parameterized; everything else is the new system:
 * capture windows, tax skim, upkeep/delinquency turnover.
 */
import { COMBAT_CONFIG } from "./combat/config.js";
import { heldPortLevyPp, type CorpAlignment, type CorpAlignmentConfig } from "./corp-alignment.js";
import { portFactionOf, type FactionSide } from "./factions.js";
import { DEFAULT_CYCLE_INTERVAL_HOURS } from "./turns.js";

export interface CaptureConfig {
  attackTurnCost: number;
  attackCooldownMs: number;
  truceHours: number;
  /** Hold cap = max(minHold, holdCapBase + floor(members / membersPerPort)). */
  minHoldCap: number;
  membersPerPort: number;
  /**
   * #361: the flat slot every corp gets before the per-member term — a solo
   * corp runs a one-port racket, three members hold two. 0 = the v2.0
   * formula (max(minHold, floor(members / membersPerPort))).
   */
  holdCapBase: number;
  /** Garrison seed = clamp(stockValue / garrisonSeedDivisor, seedMin, seedMax). */
  garrisonSeedDivisor: number;
  garrisonSeedMin: number;
  garrisonSeedMax: number;
  /** Fraction of the seed regrown per 4h tick while held (never past the seed — #363). */
  garrisonRegrowthPerTick: number;
  /**
   * #359: fraction of the seed a NEUTRAL port regrows per 4h tick. It used to
   * reseed fully every tick, which against a 1h attack cooldown made solo
   * capture impossible. 1 = the old full reseed.
   */
  neutralRegrowthPerTick: number;
  /** Siege weights (v1): fighters ×0.8 (×aiBoost), shields ×1.2, torps ×2.0. */
  combatAiBoost: number;
  /** Win skim = min(max(winSkimFloor, stockValue × winSkimFactor), winSkimCap) — #360. */
  winSkimFactor: number;
  winSkimCap: number;
  /** #360: every won siege round pays at least this much (0 = no floor). */
  winSkimFloor: number;
  /** Raze loot = min(stockValue × razeLootFactor, razeLootCap). */
  razeLootFactor: number;
  razeLootCap: number;
  /** #360: a razed port cannot be razed again for this many days (0 = no lock). */
  razeLockDays: number;
  /** Holding-corp take of port tax revenue (the rest burns). */
  taxSkim: number;
  /** Holding-corp members trade at tax × this factor. */
  memberTaxFactor: number;
  /** Everyone else pays this many extra percentage points (occupation levy). */
  occupationLevyPp: number;
  /** Upkeep per 4h tick = max(upkeepFloor, stockValue × upkeepFactor). */
  upkeepFloor: number;
  upkeepFactor: number;
  /**
   * #358: the protection levy — "NPC commerce pays whoever holds the port".
   * Per 4h tick, stockValue × levyFactor is MINTED into the holding corp's
   * bank (credit ledger faucet `port_levy`) before upkeep is charged. Paid
   * regardless of the port's tax rate, so 0%-tax pirate and blackmarket
   * ports are worth holding too. 0 = no levy (the v2.0 economy).
   */
  levyFactor: number;
  /** #363: price per garrison fighter a holding-corp member buys (credit sink `port_fortify`). */
  fortifyCostPerFighter: number;
  /** #363: fortification tops a held port's garrison up to seed × this, never beyond. */
  fortifyCapMultiple: number;
  /** Consecutive unpaid ticks before the port reverts to neutral. */
  delinquencyTicks: number;
  /** Alignment nudges per attack attempt (v1 faction consequences). */
  alignmentDeltaUnderworldPort: number;
  alignmentDeltaNeutralPort: number;
  /**
   * Factions spec: sieging a FEDERATION-aligned port is the loudest lawless
   * act in the game and costs more than raiding a nobody. Optional so live
   * galaxies inherit the default without a config paste.
   */
  alignmentDeltaFederationPort?: number;
  /** Archetypes that can never be attacked or held. */
  protectedArchetypes: string[];
  /**
   * Hull spec §3.3: siege-defeat loss rate — fraction of fighters lost and of
   * the defense pool (shields + hull) taken as spill damage. Replaces v1's
   * disable-and-wipe.
   */
  defeatLossRate: number;
  /**
   * #364 lawful port stake ("silent partner"). A lawful captain buys a stake
   * for max(stakePriceFloor, stockValue × stakePriceFactor) — burned (credit
   * sink `port_stake`) — and each 4h tick receives floor(levy × stakeLevyShare)
   * carved OUT of the port's levy (faucet `port_stake_dividend`; the holder's
   * `port_levy` shrinks by exactly that much, so the tick never mints more
   * than portLevyPerTick). At most maxStakesPerPort stakes per port
   * (maxStakesPerPort × stakeLevyShare ≤ 1, validated) and maxStakesPerPlayer
   * per captain. maxStakesPerPort 0 = stakes off.
   */
  stakePriceFactor: number;
  stakePriceFloor: number;
  stakeLevyShare: number;
  maxStakesPerPort: number;
  maxStakesPerPlayer: number;
}

/** Factions spec: −25 for a Federation-aligned port (vs −10 for a nobody). */
export const DEFAULT_FEDERATION_PORT_SIEGE_ALIGNMENT = -25;

export const DEFAULT_CAPTURE_CONFIG: CaptureConfig = {
  attackTurnCost: 3,
  attackCooldownMs: 60 * 60 * 1000,
  truceHours: 24,
  minHoldCap: 1,
  membersPerPort: 3,
  holdCapBase: 1,
  garrisonSeedDivisor: 100_000,
  garrisonSeedMin: 30,
  garrisonSeedMax: 200,
  garrisonRegrowthPerTick: 0.1,
  neutralRegrowthPerTick: 0.1,
  combatAiBoost: 1.2,
  // #360: 0.05% of stock, at least 2k, at most 10k (a 7M standard port pays ~3.5k).
  winSkimFactor: 0.0005,
  winSkimCap: 10_000,
  winSkimFloor: 2_000,
  razeLootFactor: 0.1,
  razeLootCap: 100_000,
  razeLockDays: 7,
  taxSkim: 0.5,
  memberTaxFactor: 0.5,
  occupationLevyPp: 0.01,
  upkeepFloor: 500,
  // #358: upkeep 0.25% → 0.1% and a 0.2% levy — a ~7M standard port nets
  // ~+7k per tick (~+42k/day) before any tax income.
  upkeepFactor: 0.001,
  levyFactor: 0.002,
  fortifyCostPerFighter: 150,
  fortifyCapMultiple: 2,
  delinquencyTicks: 2,
  alignmentDeltaUnderworldPort: 10,
  alignmentDeltaNeutralPort: -10,
  alignmentDeltaFederationPort: DEFAULT_FEDERATION_PORT_SIEGE_ALIGNMENT,
  // Starports are infrastructure, not prizes: the sector-0 capital rule
  // extends to the territory-v2 starports (Pirate Haven, Merchant Exchange).
  protectedArchetypes: ["stardock", "federation", "pirate_haven", "merchant_exchange"],
  defeatLossRate: COMBAT_CONFIG.DEFEAT_LOSS_RATE,
  // #364: a ~7M standard port — a 350k stake earns 1.4k per tick (8.4k/day),
  // paying back in ~6 weeks of a 180-day season; four partners take 40% of
  // the levy, the holder keeps the rest.
  stakePriceFactor: 0.05,
  stakePriceFloor: 25_000,
  stakeLevyShare: 0.1,
  maxStakesPerPort: 4,
  maxStakesPerPlayer: 5,
};

export function validateCaptureConfig(c: CaptureConfig): string[] {
  const errors: string[] = [];
  if (c.taxSkim < 0 || c.taxSkim > 1) errors.push("capture: taxSkim must be in [0,1]");
  if (!(c.defeatLossRate > 0) || c.defeatLossRate > 1) errors.push("capture: defeatLossRate must be in (0,1]");
  if (c.memberTaxFactor < 0 || c.memberTaxFactor > 1) errors.push("capture: memberTaxFactor must be in [0,1]");
  if (c.garrisonSeedMin > c.garrisonSeedMax) errors.push("capture: garrison seed bounds inverted");
  if (c.delinquencyTicks < 1) errors.push("capture: delinquencyTicks must be >= 1");
  if (c.protectedArchetypes.length === 0) errors.push("capture: protectedArchetypes must not be empty");
  // W2 knobs (#358–#363). Every stored row predates them and inherits the
  // defaults through mergeStoredCaptureConfig, so these never reject a
  // live row — they only guard console writes.
  const nonNegative: Array<[string, number]> = [
    ["holdCapBase", c.holdCapBase],
    ["winSkimFloor", c.winSkimFloor],
    ["razeLockDays", c.razeLockDays],
    ["levyFactor", c.levyFactor],
    ["fortifyCostPerFighter", c.fortifyCostPerFighter],
    ["stakePriceFactor", c.stakePriceFactor],
    ["stakePriceFloor", c.stakePriceFloor],
    ["maxStakesPerPort", c.maxStakesPerPort],
    ["maxStakesPerPlayer", c.maxStakesPerPlayer],
  ];
  for (const [k, v] of nonNegative) {
    if (!Number.isFinite(v) || v < 0) errors.push(`capture: ${k} must be a number >= 0`);
  }
  if (!Number.isInteger(c.holdCapBase)) errors.push("capture: holdCapBase must be an integer");
  if (!Number.isFinite(c.neutralRegrowthPerTick) || c.neutralRegrowthPerTick <= 0 || c.neutralRegrowthPerTick > 1) {
    errors.push("capture: neutralRegrowthPerTick must be in (0,1] (1 = full reseed every tick)");
  }
  if (!Number.isFinite(c.fortifyCapMultiple) || c.fortifyCapMultiple < 1) {
    errors.push("capture: fortifyCapMultiple must be >= 1 (1 = no fortification above the seed)");
  }
  if (!Number.isInteger(c.maxStakesPerPort) || !Number.isInteger(c.maxStakesPerPlayer)) {
    errors.push("capture: maxStakesPerPort and maxStakesPerPlayer must be integers");
  }
  if (!Number.isFinite(c.stakeLevyShare) || c.stakeLevyShare <= 0 || c.stakeLevyShare > 1) {
    errors.push("capture: stakeLevyShare must be in (0,1]");
  } else if (c.maxStakesPerPort * c.stakeLevyShare > 1 + 1e-9) {
    errors.push("capture: maxStakesPerPort × stakeLevyShare must be <= 1 — stake dividends are carved out of the levy, never minted on top of it");
  }
  if (c.levyFactor > 0.05) errors.push("capture: levyFactor must be <= 0.05 (5% of stock value per tick is a printer)");
  if (c.alignmentDeltaFederationPort !== undefined) {
    if (!Number.isFinite(c.alignmentDeltaFederationPort) || c.alignmentDeltaFederationPort > 0) {
      errors.push("capture: alignmentDeltaFederationPort must be a number <= 0 — sieging the Federation never pays lawful");
    }
  }
  return errors;
}

/**
 * Alignment cost of ATTACKING a port, by whose port it is (v1 faction
 * consequences + the factions spec's Federation clause). One copy — the siege
 * write path reads through this.
 */
export function portSiegeAlignmentDelta(config: CaptureConfig, archetype: string): number {
  if (archetype === "pirate" || archetype === "blackmarket") return config.alignmentDeltaUnderworldPort;
  if (portFactionOf(archetype) === "federation") {
    return config.alignmentDeltaFederationPort ?? DEFAULT_FEDERATION_PORT_SIEGE_ALIGNMENT;
  }
  return config.alignmentDeltaNeutralPort;
}

/**
 * Hold cap = max(minHold, holdCapBase + floor(members / membersPerPort)), plus the corp
 * alignment spec's §5.2 `committedHoldBonus` when the corp flies a committed
 * banner. That bonus is THE only numeric perk the banner buys, and it is
 * paid for by the §3 recruiting ceiling and the §5.1 territory restriction.
 * Omit `banner` (or ship the flag off) and the cap is exactly v2.0.8's.
 */
export function corpHoldCap(
  config: CaptureConfig,
  memberCount: number,
  banner?: { alignment: CorpAlignment; config: CorpAlignmentConfig }
): number {
  const base = Math.max(config.minHoldCap, config.holdCapBase + Math.floor(memberCount / config.membersPerPort));
  if (!banner || !banner.config.enabled || banner.alignment === "independent") return base;
  return base + banner.config.committedHoldBonus;
}

export function garrisonSeed(config: CaptureConfig, stockValue: number): number {
  return Math.min(config.garrisonSeedMax, Math.max(config.garrisonSeedMin, Math.floor(stockValue / config.garrisonSeedDivisor)));
}

export function upkeepDue(config: CaptureConfig, stockValue: number): number {
  return Math.max(config.upkeepFloor, Math.floor(stockValue * config.upkeepFactor));
}

/**
 * THE per-tick levy for a held port (#358): new money minted into the
 * holder's treasury every 4h tick — "NPC commerce pays protection". One copy:
 * the upkeep tick pays it, the port status read previews it, and the lawful
 * port stake (#364) reuses it for its own share.
 */
export function portLevyPerTick(config: CaptureConfig, stockValue: number): number {
  return Math.max(0, Math.floor(Math.max(0, stockValue) * config.levyFactor));
}

/** A held port's per-tick books before tax income: levy in, upkeep out. */
export function heldPortTickNet(config: CaptureConfig, stockValue: number): { levy: number; upkeep: number; net: number } {
  const levy = portLevyPerTick(config, stockValue);
  const upkeep = upkeepDue(config, stockValue);
  return { levy, upkeep, net: levy - upkeep };
}

// ---------------------------------------------------------------------------
// #364 lawful port stake — "the silent partner"
// ---------------------------------------------------------------------------

/** 4h world ticks per day — the dividend projection's multiplier. */
export const PORT_TICKS_PER_DAY = 24 / DEFAULT_CYCLE_INTERVAL_HOURS;

/** What a stake costs today: max(floor, stockValue × factor). Burned on purchase. */
export function portStakePrice(config: CaptureConfig, stockValue: number): number {
  return Math.max(config.stakePriceFloor, Math.floor(Math.max(0, stockValue) * config.stakePriceFactor));
}

/** One stake's dividend this tick: its share of THE levy (portLevyPerTick). */
export function portStakeDividend(levy: number, levyShare: number): number {
  return Math.max(0, Math.floor(Math.max(0, levy) * Math.min(1, Math.max(0, levyShare))));
}

/**
 * Split one tick's levy between the port's stakeholders and its holder. The
 * dividends come OUT of the levy: Σ dividends + holder = levy, always (the
 * holder's cut is clamped at 0 even if stored shares somehow over-commit).
 * A neutral port has no holder — only the stakeholders' slices are minted
 * and the rest of the levy simply isn't collected.
 */
export function splitPortLevy(levy: number, shares: number[]): { dividends: number[]; holder: number } {
  const total = Math.max(0, Math.floor(levy));
  const dividends: number[] = [];
  let left = total;
  for (const share of shares) {
    const d = Math.min(left, portStakeDividend(total, share));
    dividends.push(d);
    left -= d;
  }
  return { dividends, holder: left };
}

/**
 * Which side a port act was done FOR: a pirate-bannered corp, or a captain
 * whose own alignment sits in the pirate band (factionSideOf, ±memberAlignment).
 * Either makes it a pirate-side act.
 */
export function isPirateSideAct(personalSide: FactionSide, banner: CorpAlignment | null | undefined): boolean {
  return personalSide === "pirate" || banner === "pirate";
}

/**
 * A pirate-side capture or a raze wipes every stake (no refund); a lawful or
 * neutral capture, a release, and a delinquency revert keep them.
 */
export function stakesSurvive(event: { kind: "capture"; pirateSide: boolean } | { kind: "raze" }): boolean {
  if (event.kind === "raze") return false;
  return !event.pirateSide;
}

export type PortStakeBlock =
  | "STAKES_OFF"
  | "NOT_LAWFUL"
  | "PROTECTED"
  | "UNDERWORLD_PORT"
  | "PIRATE_HELD"
  | "ALREADY_STAKED"
  | "PORT_FULL"
  | "PLAYER_FULL";

/** Why this captain can't buy a stake here (null = they can, credits aside). One copy: buy + quote. */
export function portStakeBlock(
  config: CaptureConfig,
  input: {
    playerSide: FactionSide;
    archetype: string;
    pirateHeld: boolean;
    alreadyStaked: boolean;
    portStakes: number;
    playerStakes: number;
  }
): PortStakeBlock | null {
  if (config.maxStakesPerPort <= 0) return "STAKES_OFF";
  if (config.protectedArchetypes.includes(input.archetype)) return "PROTECTED";
  if (portFactionOf(input.archetype) === "pirate") return "UNDERWORLD_PORT";
  if (input.playerSide !== "federation") return "NOT_LAWFUL";
  if (input.pirateHeld) return "PIRATE_HELD";
  if (input.alreadyStaked) return "ALREADY_STAKED";
  if (input.portStakes >= config.maxStakesPerPort) return "PORT_FULL";
  if (input.playerStakes >= config.maxStakesPerPlayer) return "PLAYER_FULL";
  return null;
}

/** Player-readable reason for each block (buy errors + the quote card). */
export const PORT_STAKE_BLOCK_MESSAGES: Record<PortStakeBlock, string> = {
  STAKES_OFF: "Port stakes are not offered in this galaxy",
  NOT_LAWFUL: "Only lawful captains (Federation-aligned) can buy a silent-partner stake",
  PROTECTED: "Starports are not for sale",
  UNDERWORLD_PORT: "The Federation doesn't bankroll pirate and black-market ports",
  PIRATE_HELD: "Pirates hold this port — no lawful captain buys in here",
  ALREADY_STAKED: "You already hold a stake in this port",
  PORT_FULL: "This port has all the silent partners it takes",
  PLAYER_FULL: "You hold as many port stakes as you can",
};

/**
 * THE holder's cut of one trade's tax (conflict spec §3.3) — the trade tx
 * pays it and the port P&L (#362) measures it; the rest of the tax burns.
 */
export function heldPortTaxSkim(config: CaptureConfig, tax: number): number {
  if (!(tax > 0)) return 0;
  return Math.max(0, Math.floor(tax * config.taxSkim));
}

/** Siege win skim (#360): stock × factor ×(1 + raid_loot_bonus), floored, capped. */
export function siegeWinSkim(config: CaptureConfig, stockValue: number, lootBonus = 0): number {
  const scaled = Math.floor(stockValue * config.winSkimFactor * (1 + lootBonus));
  return Math.min(Math.max(config.winSkimFloor, scaled), config.winSkimCap);
}

/** Raze loot (spec §3.4): stockValue × factor ×(1 + raid_loot_bonus), capped. */
export function razeLoot(config: CaptureConfig, stockValue: number, lootBonus = 0): number {
  return Math.min(Math.floor(stockValue * config.razeLootFactor * (1 + lootBonus)), config.razeLootCap);
}

/** #360: when a razed port may be razed again (null = never razed, or no lock configured). */
export function razeLockedUntil(config: CaptureConfig, lastRazedAt: Date | null): Date | null {
  if (!lastRazedAt || config.razeLockDays <= 0) return null;
  return new Date(lastRazedAt.getTime() + config.razeLockDays * 86_400_000);
}

/**
 * One 4h tick of garrison regrowth (#359/#363): a garrison below `target`
 * regrows `ceil(target × rate)` toward it and stops AT it; a garrison already
 * at or above the target — fighters a holder bought — is never stripped.
 * Held ports regrow at `garrisonRegrowthPerTick`, neutral ones at
 * `neutralRegrowthPerTick` (1 = the old full reseed).
 */
export function regrowGarrison(config: CaptureConfig, current: number, target: number, held: boolean): number {
  if (current >= target) return current;
  const rate = held ? config.garrisonRegrowthPerTick : config.neutralRegrowthPerTick;
  return Math.min(target, current + Math.max(1, Math.ceil(target * rate)));
}

/** #363: the most garrison fortification can top a port up to. */
export function fortifyCap(config: CaptureConfig, seed: number): number {
  return Math.floor(seed * config.fortifyCapMultiple);
}

/**
 * #363: how many of the `requested` fighters a holder can actually buy (the
 * cap is seed × fortifyCapMultiple, counting the garrison already there) and
 * what they cost.
 */
export function fortifyQuote(
  config: CaptureConfig,
  input: { garrison: number; seed: number; requested: number }
): { fighters: number; cost: number; cap: number } {
  const cap = fortifyCap(config, input.seed);
  const room = Math.max(0, cap - input.garrison);
  const fighters = Math.max(0, Math.min(Math.floor(input.requested), room));
  return { fighters, cost: fighters * config.fortifyCostPerFighter, cap };
}

export interface SiegeAttacker {
  fighters: number;
  shields: number;
  torps: number;
  hull: number;
  hasCombatAi: boolean;
  /** Enforcer-line siege_bonus signature ability — attacker power ×(1+value). */
  siegeBonus?: number;
  /** Raider-line raid_loot_bonus signature ability — loot/skim ×(1+value), still capped. */
  lootBonus?: number;
}

export interface SiegeResult {
  won: boolean;
  winProbability: number;
  garrisonAfter: number;
  /**
   * fighters = units lost; damage = shield-directed damage to run through
   * applyDamageWithHullSpill (hull spec §3.3 — no more disable-and-wipe).
   */
  attackerLosses: { fighters: number; damage: number };
  skim: number;
}

/** One siege round (v1 resolveSiegeCombat, parameterized). */
export function resolveSiege(
  config: CaptureConfig,
  attacker: SiegeAttacker,
  defense: { garrison: number; shieldBonus: number; structuralDefense: number },
  stockValue: number,
  rng: () => number
): SiegeResult {
  const attackerPower =
    (Math.ceil(attacker.fighters * (attacker.hasCombatAi ? config.combatAiBoost : 1)) * 0.8 +
      attacker.shields * 1.2 +
      attacker.torps * 2.0) *
    (1 + (attacker.siegeBonus ?? 0));
  const defenderPower = Math.max(10, defense.garrison * 0.8 * (1 + defense.shieldBonus) + defense.structuralDefense);
  const drizzle = (rng() * 2 - 1) * 0.02;
  const winProbability = Math.min(1, Math.max(0, attackerPower / (attackerPower + defenderPower) + drizzle));
  const won = rng() < winProbability;

  if (won) {
    return {
      won,
      winProbability,
      garrisonAfter: Math.floor(defense.garrison * 0.5),
      attackerLosses: {
        fighters: Math.floor(attacker.fighters * (1 - winProbability) * 0.3),
        // v1-parity shield loss expressed as damage — never exceeds current
        // shields on a win, so it cannot spill.
        damage: Math.floor(attacker.shields * (1 - winProbability) * 0.2),
      },
      skim: siegeWinSkim(config, stockValue, attacker.lootBonus ?? 0),
    };
  }
  // Hull spec §3.3: defeat = heavy fighter/shield loss with hull spill, NO disable.
  return {
    won,
    winProbability,
    garrisonAfter: Math.floor(defense.garrison * 0.8),
    attackerLosses: {
      fighters: Math.floor(attacker.fighters * config.defeatLossRate),
      damage: Math.floor((attacker.shields + attacker.hull) * config.defeatLossRate),
    },
    skim: 0,
  };
}

/**
 * Effective tax at a held port (spec §3.3): members half, others +levy.
 *
 * The corp alignment spec §5.3 adds ONE term for non-members — the levy is
 * waived for a trader on the holder's side and raised to `hostileLevyPp` for
 * one on the opposite side. Side is the trader's PERSONAL alignment
 * (`playerAlignmentFaction`), never their corp, so there is nothing to
 * banner-shop. Omit `banner` (or ship the flag off) and this is exactly
 * v2.0.8's two-branch function.
 */
export function heldPortTaxRate(
  config: CaptureConfig,
  baseRate: number,
  isHoldingCorpMember: boolean,
  banner?: { holderBanner: CorpAlignment; traderSide: FactionSide; config: CorpAlignmentConfig }
): number {
  if (isHoldingCorpMember) return baseRate * config.memberTaxFactor;
  const levy = banner
    ? heldPortLevyPp(banner.config, config.occupationLevyPp, banner.traderSide, banner.holderBanner)
    : config.occupationLevyPp;
  return baseRate + levy;
}
