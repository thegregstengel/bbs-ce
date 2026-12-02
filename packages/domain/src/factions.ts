/**
 * Factions — spec v1.0 (signed 2026-07-08): a side you take.
 *
 * Two axes: ALIGNMENT (which side; ±500 = member; clamped ON WRITE at the
 * single mutation path) and STANDING (what that side owes you; earned by
 * service, decaying 1%/day). Trader rep is formalized as Merchant Guild
 * standing — same mechanics, third non-combat faction.
 *
 * Everything tunable lives on FactionConfig (game_config `factions`):
 * benefit tiers, decay, rank ladders, the §4 price bands, the capital
 * docking threshold, standing rewards/losses, and the §6 war weights.
 */

import { DEFAULT_MARKET_TUNING, minBuyMultiplier, type MarketTuning } from "./market.js";

export type FactionId = "federation" | "pirate" | "guild";
export type FactionSide = "federation" | "pirate" | "neutral";

export interface FactionConfig {
  /** ±threshold where alignment makes you a member. */
  memberAlignment: number;
  /** |alignment| for elite content. */
  eliteAlignment: number;
  /** Own-faction standing required for member-tier content. */
  memberStanding: number;
  /** #1065 tier table (spec §4): [alignment threshold, benefit fraction]. */
  benefitTiers: Array<[number, number]>;
  /** Daily standing decay fraction (the B9 upkeep knob). */
  standingDecayPerDay: number;
  /** Guild price band half-width (±10% at the extremes). */
  guildPriceBand: number;
  /** Standing at which the guild band saturates. */
  guildBandStanding: number;
  /**
   * §4 alignment price band at faction-owned ports: friendly buys scale
   * down to −20%; hostile buys scale up to +50% (and hostile sells are
   * penalized by the inverse). v1 reputationPricing constants.
   */
  pricing: { friendlyMaxDiscount: number; hostileMaxMarkup: number };
  /**
   * §4 docking: faction capitals deny wrong-side hostiles past this
   * |alignment| (stardock denies < −threshold, pirate_haven > +threshold).
   */
  dockingHostileThreshold: number;
  /** Rank ladders (§3, v1 thresholds — labels + the member gate only). */
  ranks: { thresholds: number[]; names: Record<FactionId, string[]> };
  /** Standing earned by service (§3). */
  standingRewards: {
    /** Enemy-faction NPC kill: +perTier × NPC tier. */
    npcKillPerTier: number;
    /** Capturing a port in ENEMY space. */
    enemyPortCapture: number;
    /** Honest trade leg (Merchant Guild). */
    guildTradeLeg: number;
  };
  /** Standing lost by betrayal (§3). */
  standingLosses: {
    /** Attacking a faction's port. */
    portAttack: number;
    /** Killing a faction's own NPC: −perTier × NPC tier. */
    npcKillPerTier: number;
  };
  /** §6 war score weights (defense accrual arrives with port-defense stats). */
  warWeights: { enemyNpcKill: number; enemyPortCapture: number; factionMission: number };
  /**
   * §2 deed table: alignment applied PER Mining Worker jettisoned (v1
   * jettisonWorkersV1 ALIGNMENT_PER_WORKER = −10). The designed fast lever
   * toward Pirate. Integer in [−1000, 0]; 0 disables the lever's alignment
   * effect. Top-level scalar, so stored `factions` rows that predate it pick
   * up the default through mergeStoredFactionConfig — no console paste.
   */
  jettisonWorkerAlignment: number;
  /**
   * Lucifer / #601: on turn-renewal materialization, captains at alignment
   * ≥ this value who sit in Federation territory are towed to a non-Fed
   * sector. Integer in [1, 1000]; defaults-fallback (no console paste).
   * Does NOT remove SAFE_TERRITORY — only the tow.
   */
  fedTowAlignment: number;
}

export const DEFAULT_FACTION_CONFIG: FactionConfig = {
  memberAlignment: 500,
  eliteAlignment: 750,
  memberStanding: 1_000,
  benefitTiers: [
    [500, 0.02],
    [600, 0.03],
    [750, 0.04],
    [900, 0.05],
  ],
  standingDecayPerDay: 0.01,
  guildPriceBand: 0.1,
  guildBandStanding: 1_000,
  pricing: { friendlyMaxDiscount: 0.2, hostileMaxMarkup: 0.5 },
  dockingHostileThreshold: 300,
  ranks: {
    thresholds: [0, 1_000, 2_500, 5_000, 10_000],
    names: {
      federation: ["Cadet", "Lieutenant", "Commander", "Captain", "Admiral"],
      pirate: ["Crew", "Quartermaster", "First Mate", "Captain", "Pirate Lord"],
      guild: ["Peddler", "Broker", "Trader", "Merchant", "Magnate"],
    },
  },
  standingRewards: { npcKillPerTier: 15, enemyPortCapture: 100, guildTradeLeg: 1 },
  standingLosses: { portAttack: 15, npcKillPerTier: 15 },
  warWeights: { enemyNpcKill: 1, enemyPortCapture: 10, factionMission: 3 },
  jettisonWorkerAlignment: -10,
  fedTowAlignment: 1000,
};

export function validateFactionConfig(config: FactionConfig): string[] {
  const errors: string[] = [];
  if (config.memberAlignment <= 0 || config.memberAlignment > 1000) errors.push("factions: bad memberAlignment");
  if (config.eliteAlignment <= config.memberAlignment) errors.push("factions: elite must exceed member alignment");
  if (config.standingDecayPerDay < 0 || config.standingDecayPerDay >= 1) errors.push("factions: bad decay");
  for (let i = 1; i < config.benefitTiers.length; i++) {
    if (
      config.benefitTiers[i]![0] <= config.benefitTiers[i - 1]![0] ||
      config.benefitTiers[i]![1] <= config.benefitTiers[i - 1]![1]
    ) {
      errors.push("factions: benefit tiers must ascend");
    }
  }
  if ((config.benefitTiers[config.benefitTiers.length - 1]?.[1] ?? 0) > 0.25) errors.push("factions: benefit cap out of range");
  if (config.pricing.friendlyMaxDiscount < 0 || config.pricing.friendlyMaxDiscount >= 1) {
    errors.push("factions: bad friendlyMaxDiscount");
  }
  if (config.pricing.hostileMaxMarkup < 0) errors.push("factions: bad hostileMaxMarkup");
  if (config.dockingHostileThreshold <= 0 || config.dockingHostileThreshold > 1000) {
    errors.push("factions: bad dockingHostileThreshold");
  }
  const { thresholds, names } = config.ranks;
  if (thresholds.length === 0 || thresholds[0] !== 0) errors.push("factions: rank thresholds must start at 0");
  for (let i = 1; i < thresholds.length; i++) {
    if (thresholds[i]! <= thresholds[i - 1]!) errors.push("factions: rank thresholds must ascend");
  }
  for (const faction of ["federation", "pirate", "guild"] as const) {
    if ((names[faction]?.length ?? 0) !== thresholds.length) {
      errors.push(`factions: rank names for ${faction} must match thresholds length`);
    }
  }
  for (const [key, value] of [
    ...Object.entries(config.standingRewards),
    ...Object.entries(config.standingLosses),
    ...Object.entries(config.warWeights),
  ]) {
    if (!(value >= 0)) errors.push(`factions: ${key} must be >= 0`);
  }
  const jettison = config.jettisonWorkerAlignment;
  if (!Number.isInteger(jettison) || jettison < -1000 || jettison > 0) {
    errors.push(`factions: jettisonWorkerAlignment must be an integer in [-1000, 0] (got ${jettison})`);
  }
  const fedTow = config.fedTowAlignment;
  if (!Number.isInteger(fedTow) || fedTow < 1 || fedTow > 1000) {
    errors.push(`factions: fedTowAlignment must be an integer in [1, 1000] (got ${fedTow})`);
  }
  return errors;
}

/** THE alignment write path (§2): every mutation flows through here. */
export function clampAlignment(value: number): number {
  return Math.max(-1000, Math.min(1000, Math.round(value)));
}

export function applyAlignmentDeed(current: number, delta: number): number {
  return clampAlignment(current + delta);
}

/** Which side alignment puts you on (±member threshold). */
export function factionSideOf(alignment: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): FactionSide {
  if (alignment >= config.memberAlignment) return "federation";
  if (alignment <= -config.memberAlignment) return "pirate";
  return "neutral";
}

/** #1065 benefit tiers (spec §4) — shared by combat bonus AND service discount. */
export function factionBenefit(alignment: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): number {
  const magnitude = Math.abs(alignment);
  let benefit = 0;
  for (const [threshold, value] of config.benefitTiers) {
    if (magnitude >= threshold) benefit = value;
  }
  return benefit;
}

/** Combat bonus (attack+defense multiplier): 1 + benefit. */
export function factionCombatMultiplier(alignment: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): number {
  return 1 + factionBenefit(alignment, config);
}

/**
 * Service discount at an OWN-faction port (§4 — the v1 dead leg, wired):
 * returns the multiplier to apply to the service price.
 */
export function factionServiceMultiplier(
  alignment: number,
  portFaction: FactionSide,
  config: FactionConfig = DEFAULT_FACTION_CONFIG
): number {
  const side = factionSideOf(alignment, config);
  if (side === "neutral" || side !== portFaction) return 1;
  return 1 - factionBenefit(alignment, config);
}

/** Alignment tier names (v1 ladder). */
export function alignmentTier(alignment: number): string {
  if (alignment >= 900) return "Paragon";
  if (alignment >= 750) return "Hero";
  if (alignment >= 600) return "Champion";
  if (alignment >= 500) return "Ally";
  if (alignment > 250) return "Law-Leaning";
  if (alignment >= -250) return "True Neutral";
  if (alignment > -500) return "Chaos-Leaning";
  if (alignment > -600) return "Rogue";
  if (alignment > -750) return "Villain";
  if (alignment > -900) return "Terror";
  return "Scourge";
}

/** Standing rank title (cosmetic except the memberStanding gate). */
export function standingRank(
  faction: FactionId,
  standing: number,
  config: FactionConfig = DEFAULT_FACTION_CONFIG
): string {
  const { thresholds, names } = config.ranks;
  let idx = 0;
  for (let i = 0; i < thresholds.length; i++) if (standing >= thresholds[i]!) idx = i;
  return names[faction][idx]!;
}

/** Daily decay (§3): standing is a garden, not a ratchet. */
export function decayStanding(standing: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): number {
  return Math.floor(standing * (1 - config.standingDecayPerDay));
}

/**
 * Guild price multiplier for player BUYS: 1.0 at unknown (standing 0),
 * down to 1−band at saturation. BUY-SIDE ONLY — a sell-side bonus would
 * let high standing break the market's round-trip-loses invariant.
 */
export function guildBuyMultiplier(standing: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): number {
  const t = Math.min(1, Math.max(0, standing / config.guildBandStanding));
  return 1 - config.guildPriceBand * t;
}

/** Standing earned for killing an NPC of the OPPOSING faction (+15 × tier — v1). */
export function npcKillStanding(tier: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): number {
  return config.standingRewards.npcKillPerTier * Math.max(1, tier);
}

/** Standing LOST with the killed NPC's own faction (§3 — betrayal bleeds). */
export function npcKillStandingLoss(tier: number, config: FactionConfig = DEFAULT_FACTION_CONFIG): number {
  return config.standingLosses.npcKillPerTier * Math.max(1, tier);
}

/** Which faction a port archetype belongs to (service-discount eligibility). */
export function portFactionOf(archetype: string): FactionSide {
  if (archetype === "federation" || archetype === "stardock") return "federation";
  if (archetype === "pirate" || archetype === "blackmarket" || archetype === "pirate_haven") return "pirate";
  return "neutral"; // merchant_exchange is deliberately neutral (item 12)
}

// ---------------------------------------------------------------------------
// §4 pricing — ONE function computes every per-player price modifier; the
// trade tx and the quote sheet both read through it.
// ---------------------------------------------------------------------------

/**
 * Which faction alignment-prices a port. Deliberately NARROWER than
 * portFactionOf: only the federation/pirate archetypes and the two faction
 * starports carry the §4 band. The merchant_exchange and every neutral
 * archetype never alignment-price, and the blackmarket is excluded — its
 * economics belong to the smuggling stack (fence spreads), not this band.
 */
export function alignmentPricedFactionOf(archetype: string): FactionSide {
  if (archetype === "federation" || archetype === "stardock") return "federation";
  if (archetype === "pirate" || archetype === "pirate_haven") return "pirate";
  return "neutral";
}

export interface PortPriceModifiers {
  /** Multiplier on what the player PAYS (buys). */
  buy: number;
  /** Multiplier on what the player RECEIVES (sells). */
  sell: number;
  /** Alignment component of the buy multiplier (1 = no effect). */
  alignmentBuy: number;
  /** Guild component of the buy multiplier (1 = no effect). */
  guildBuy: number;
  /** The faction whose band applied ("neutral" = none). */
  portFaction: FactionSide;
}

/**
 * The §4 price bands, combined (v1 reputationPricing ported):
 *
 * - Alignment band at faction-priced ports: friendly buys scale linearly to
 *   −friendlyMaxDiscount at ±1000; hostile buys to +hostileMaxMarkup.
 * - Guild band at EVERY port: buys scale to −guildPriceBand at saturation.
 * - SELLS: hostile players receive the inverse penalty (× 1/(1+markup)).
 *   The v1 friendly SELL bonus is deliberately dropped — paired with the
 *   buy discount it printed money against the market engine's
 *   round-trip-loses invariant (same doctrine as the guild band being
 *   buy-side only). Modifiers only ever help what you pay, never what
 *   you're paid.
 * - THE FLOOR (v2.0.8): buy-side-only was NOT enough. The market's spread is
 *   `sellFactor` (0.9), so a combined buy multiplier below it inverts the
 *   spread — 0.8 alignment × 0.9 guild = 0.72 paid vs 0.90 received made a
 *   same-port round trip +22.5%, at four archetypes that are all
 *   `pressureEligible: false` so nothing damped it. The combined multiplier
 *   is now clamped at `minBuyMultiplier(sell)`; both reported components are
 *   shrunk in the same proportion so what the quote sheet shows still
 *   multiplies out to what the till charges.
 */
export function portPriceModifiers(
  player: { alignment: number; guildStanding: number },
  archetype: string,
  config: FactionConfig = DEFAULT_FACTION_CONFIG,
  tuning: Pick<MarketTuning, "sellFactor"> = DEFAULT_MARKET_TUNING
): PortPriceModifiers {
  const portFaction = alignmentPricedFactionOf(archetype);
  let alignmentBuy = 1;
  let sell = 1;
  if (portFaction !== "neutral") {
    const clamped = clampAlignment(player.alignment);
    // Federation ports favor positive alignment; pirate ports the mirror.
    const effective = portFaction === "federation" ? clamped : -clamped;
    const ratio = effective / 1000;
    if (ratio >= 0) {
      alignmentBuy = 1 - ratio * config.pricing.friendlyMaxDiscount;
    } else {
      alignmentBuy = 1 + Math.abs(ratio) * config.pricing.hostileMaxMarkup;
      sell = 1 / alignmentBuy; // hostile sells earn less (never more — see doc)
    }
  }
  let guildBuy = guildBuyMultiplier(player.guildStanding, config);
  let buy = alignmentBuy * guildBuy;
  const floor = minBuyMultiplier(sell, tuning);
  if (buy < floor) {
    // Shrink both discounts by the same power so alignmentBuy × guildBuy is
    // still EXACTLY the combined multiplier (buy^k = floor, k ∈ (0,1)).
    const k = Math.log(floor) / Math.log(buy);
    alignmentBuy = Math.pow(alignmentBuy, k);
    guildBuy = Math.pow(guildBuy, k);
    buy = floor;
  }
  return { buy, sell, alignmentBuy, guildBuy, portFaction };
}

// ---------------------------------------------------------------------------
// §4 docking — faction capitals deny wrong-side hostiles.
// ---------------------------------------------------------------------------

/** The tiered starports (design B6) — the three ports@v2 starport archetypes. */
/**
 * Where the bounty REGISTRIES are — the two faction capitals, and the only
 * two places a bounty office exists.
 *
 * One copy, because both halves need it and they used to disagree: the
 * server gated the office on the `banking` SERVICE (four archetypes bank, so
 * the neutral Merchant Exchange had an office the floor plan forbids), while
 * claim redemption keyed off the capitals. The client's starport floor plan
 * asked neither and drew a bounty board everywhere.
 */
export const REGISTRY_ARCHETYPES = { federation: "stardock", pirate: "pirate_haven" } as const;

export function isRegistryArchetype(archetype: string): boolean {
  return (Object.values(REGISTRY_ARCHETYPES) as readonly string[]).includes(archetype);
}

export const STARPORT_ARCHETYPES = ["stardock", "pirate_haven", "merchant_exchange"] as const;
export function isStarportArchetype(archetype: string): boolean {
  return (STARPORT_ARCHETYPES as readonly string[]).includes(archetype);
}

/** The two faction capitals ("docking" = opening their starport screen). */
export function capitalFactionOf(archetype: string): Extract<FactionSide, "federation" | "pirate"> | null {
  if (archetype === "stardock") return "federation";
  if (archetype === "pirate_haven") return "pirate";
  return null; // merchant_exchange is open to all alignments (item 21)
}

/**
 * §4 docking gate: stardock denies alignment < −threshold, pirate_haven
 * denies > +threshold; everything else (incl. merchant_exchange) is open.
 * Returns the denying capital faction, or null when docking is allowed.
 */
export function dockingDeniedBy(
  alignment: number,
  archetype: string,
  config: FactionConfig = DEFAULT_FACTION_CONFIG
): Extract<FactionSide, "federation" | "pirate"> | null {
  const capital = capitalFactionOf(archetype);
  if (!capital) return null;
  const threshold = config.dockingHostileThreshold;
  if (capital === "federation" && alignment < -threshold) return "federation";
  if (capital === "pirate" && alignment > threshold) return "pirate";
  return null;
}
