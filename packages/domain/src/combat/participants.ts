/**
 * Combat participant builders — the one copy of v1's role/loot/cap tables
 * (ShipRoles.ts) and the #1064 alignment-classifies-PvP mapping, turned into
 * pure functions over catalog + DB row shapes. Conflict spec §2.
 */
import type { Commodity, FactionAlignment, Region } from "../resources.js";
import { COUNCIL_WRIT_DEFENSE_BONUS, type ShipClassRow } from "../ship-catalog.js";
import type { CombatParticipant, ShipRole, SpecialAbility } from "./resolver.js";

/** v1 loot factors by faction alignment (spec §2): pirates loot hardest. */
export const ALIGNMENT_LOOT_FACTORS: Record<FactionAlignment, { credits: number; cargo: number }> = {
  neutral: { credits: 0.25, cargo: 0.3 },
  federation: { credits: 0.2, cargo: 0.25 },
  pirate: { credits: 0.35, cargo: 0.4 },
};

/**
 * v1 credit caps by hull tier (spec §2) — the LEGACY table (T6/T7 clamp to
 * T5's). Seasons created after #395 pin their own caps (hull_economy,
 * pvpCreditCapFor) and pass them as `pvpCreditCap`.
 */
export const TIER_CREDIT_CAPS = [5_000, 15_000, 40_000, 100_000, 200_000] as const;

/** Base power per tier — v1's role-table basePower normalized (tier × 100). */
export const BASE_POWER_PER_TIER = 100;

/**
 * #1064 / factions spec §2: PvP faction deltas classify by PLAYER ALIGNMENT
 * buckets at ±300 — never by ship hull. (±300 is the spec's combat/docking
 * hostility bucket; ±500 remains the MEMBERSHIP threshold for hull locks,
 * mission tiers, and the war roster.)
 */
export function playerAlignmentFaction(alignmentScore: number): FactionAlignment {
  if (alignmentScore >= 300) return "federation";
  if (alignmentScore <= -300) return "pirate";
  return "neutral";
}

function roleFor(alignment: FactionAlignment, tier: number, escape: number): ShipRole {
  return {
    offense: 1.0,
    defense: 1.0,
    escapeRating: escape,
    basePower: Math.max(1, tier) * BASE_POWER_PER_TIER,
    lootFactor: ALIGNMENT_LOOT_FACTORS[alignment],
    creditCap: TIER_CREDIT_CAPS[Math.min(Math.max(tier, 1), 5) - 1]!,
  };
}

/** Map catalog ability rows onto the resolver's wired vocabulary (spec §5). */
export function mapAbility(ability: ShipClassRow["specialAbility"]): SpecialAbility | undefined {
  if (!ability) return undefined;
  switch (ability.type) {
    case "combat_bonus":
      return { type: "combat_bonus", value: ability.value };
    case "cargo_bonus":
      return { type: "cargo_loot_bonus", value: ability.value };
    case "versatility_bonus":
      return { type: "versatility_bonus", value: ability.value };
    case "retreat_chance_bonus":
      return { type: "retreat_chance_bonus", value: ability.value };
    case "defense_bonus":
      return { type: "defense_bonus", value: ability.value };
    case "sensor_edge":
      return { type: "sensor_edge", value: ability.value };
    // council_writ (FSS Writ): the resolver sees a sensor edge PLUS +10%
    // defence (#383 — value = the defence fraction, the resolver's unit; the
    // catalog value is the cloak-reveal edge). The transponder half lives at
    // the npc entry roll.
    case "council_writ":
      return { type: "council_writ", value: COUNCIL_WRIT_DEFENSE_BONUS };
    // Consumed outside the combat resolver (holds/smuggling/siege paths;
    // sensor_mastery = cloak reveal + scanner sweep only, deliberately NOT a
    // combat stealth counter; warrant_tracking = limpet latch wiring).
    case "cargo_capacity_bonus":
    case "hidden_compartments":
    case "raid_loot_bonus":
    case "siege_bonus":
    case "sensor_mastery":
    case "warrant_tracking":
      return undefined;
  }
}

export interface PlayerCombatInputs {
  playerId: string;
  alignmentScore: number;
  xp: number;
  region: Region;
  shipClass: ShipClassRow;
  ship: { fighters: number; shields: number; torps: number; hull: number };
  credits: number;
  equippedBonuses?: import("../events.js").EquippedBonuses;
  cargo: Record<string, number>;
  techUpgrades?: Record<string, boolean>;
  /** Fighter-branch role perk (meta-social spec §6) — fraction, players only. */
  roleCombatBonus?: number;
  /**
   * Mercenary retinue fraction (mercenaries spec §2.4). Pass this ONLY when
   * the opposing participant is an NPC — that call-site discipline IS the
   * PvP firewall. PvP and both siege paths must never set it.
   */
  retinueBonus?: number;
  /**
   * #395 PvP wallet-loot cap for THIS player as the winner (the galaxy's
   * hull_economy rule via pvpCreditCapFor). Absent = the legacy tier table.
   * Pass it at PvP sites only; against NPCs loot comes off the NPC tables.
   */
  pvpCreditCap?: number;
}

export function buildPlayerParticipant(input: PlayerCombatInputs): CombatParticipant {
  const alignment = playerAlignmentFaction(input.alignmentScore);
  const ability = mapAbility(input.shipClass.specialAbility);
  // Equipped permanents (events #1111): additive stats + offense/defense pct.
  const equipped = input.equippedBonuses ?? { fighters: 0, shields: 0, torps: 0, holds: 0, attackPct: 0, defensePct: 0 };
  const baseRole = roleFor(alignment, input.shipClass.tier, input.shipClass.escape);
  return {
    id: input.playerId,
    alignment,
    xpTier: input.shipClass.tier,
    region: input.region,
    fighters: input.ship.fighters + equipped.fighters,
    shields: input.ship.shields + equipped.shields,
    torpedoes: input.ship.torps + equipped.torps,
    hull: input.ship.hull,
    role: {
      ...baseRole,
      offense: baseRole.offense * (1 + equipped.attackPct),
      defense: baseRole.defense * (1 + equipped.defensePct),
      ...(input.pvpCreditCap !== undefined ? { creditCap: input.pvpCreditCap } : {}),
    },
    ...(ability !== undefined ? { specialAbility: ability } : {}),
    isPlayer: true,
    ...(input.techUpgrades ? { techUpgrades: input.techUpgrades } : {}),
    ...(input.roleCombatBonus !== undefined ? { roleCombatBonus: input.roleCombatBonus } : {}),
    ...(input.retinueBonus !== undefined ? { retinueBonus: input.retinueBonus } : {}),
    alignmentScore: input.alignmentScore,
    credits: input.credits,
    cargo: input.cargo as Record<Commodity, number>,
  };
}

/** npcType → combat alignment (v1: PATROL=federation, PIRATE=pirate, TRADER=neutral). */
export function npcAlignment(npcType: string): FactionAlignment {
  if (npcType === "PATROL") return "federation";
  if (npcType === "PIRATE") return "pirate";
  return "neutral";
}

export interface NpcCombatInputs {
  npcId: string;
  npcType: string;
  tier: number;
  region: Region;
  stats: { fighters?: number; shields?: number; torps?: number; hull?: number; escape?: number; basePower?: number };
}

export function buildNpcParticipant(input: NpcCombatInputs): CombatParticipant {
  const alignment = npcAlignment(input.npcType);
  const tier = Math.min(Math.max(input.tier, 1), 5);
  return {
    id: input.npcId,
    alignment,
    xpTier: tier,
    region: input.region,
    fighters: input.stats.fighters ?? 0,
    shields: input.stats.shields ?? 0,
    torpedoes: input.stats.torps ?? 0,
    // NPCs die on any loss (hull spec §3.2) — hull only shapes their pool.
    hull: input.stats.hull ?? 0,
    role: {
      ...roleFor(alignment, tier, input.stats.escape ?? 0.3),
      ...(input.stats.basePower !== undefined ? { basePower: input.stats.basePower } : {}),
    },
    isPlayer: false,
  };
}

/** Deterministic replayable RNG (mulberry32) — combat logs store the seed. */
export function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
