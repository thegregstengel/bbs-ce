/**
 * Events — the missions redesign (legacy epic #1094, ported from the
 * events/ rebuild, NOT the retired missions/ engine).
 *
 * Core principle (the epic's permanent fix for "kill Peter"): every event
 * is assembled from VALIDATED, TRACKABLE objective blocks bound to real
 * entities. Structured fields are the source of truth; descriptions are
 * display-only and never matched.
 */
import { INSIGNIA_REGISTRY } from "./insignia.js";

export type EventCadence = "adhoc" | "daily" | "season";
export type EventStatus = "draft" | "scheduled" | "active" | "ended" | "archived";
export type EventBadge = "DAILY" | "EVENT" | "SEASON";
export type EventTier = "easy" | "medium" | "hard" | "elite";
export type ItemTier = "cosmetic" | "consumable" | "permanent";
export type ItemRarity = "common" | "uncommon" | "rare" | "legendary";

export function cadenceToBadge(cadence: EventCadence): EventBadge {
  return cadence === "daily" ? "DAILY" : cadence === "season" ? "SEASON" : "EVENT";
}

// ---------------------------------------------------------------------------
// Objectives + the single completion matcher
// ---------------------------------------------------------------------------

export type ObjectiveTarget =
  | { kind: "sector"; sectorNumber: number }
  | { kind: "port"; portId: string; commodity?: string }
  | { kind: "commodity"; commodity: string }
  | { kind: "npcType"; npcType: string }
  | { kind: "player"; playerId: string }
  | { kind: "any" };

export type ActionType =
  | "combat_victory"
  | "npc_defeated"
  | "trade_complete"
  | "cargo_pickup"
  | "sector_visit"
  | "scan_complete"
  | "planet_claimed"
  | "planet_upgraded"
  | "ship_upgraded"
  | "bank_deposit"
  | "bank_withdraw"
  | "bounty_collected"
  | "contraband_sold";

/** Actions that advance by `amount`; everything else advances by 1. */
export const QUANTITY_ACTIONS: ReadonlySet<ActionType> = new Set([
  "trade_complete",
  "cargo_pickup",
  "bank_deposit",
  "bank_withdraw",
  "contraband_sold",
]);

/** Which target kinds each action may bind (resolver rejects others). */
export const TARGET_KINDS_BY_ACTION: Record<ActionType, ReadonlyArray<ObjectiveTarget["kind"]>> = {
  combat_victory: ["player", "any"],
  npc_defeated: ["npcType", "any"],
  trade_complete: ["port", "commodity", "sector", "any"],
  cargo_pickup: ["port", "commodity", "sector", "any"],
  sector_visit: ["sector", "any"],
  scan_complete: ["sector", "any"],
  planet_claimed: ["sector", "any"],
  planet_upgraded: ["any"],
  ship_upgraded: ["any"],
  bank_deposit: ["any"],
  bank_withdraw: ["any"],
  bounty_collected: ["any"],
  contraband_sold: ["commodity", "any"],
};

export interface EventObjective {
  id: string;
  actionType: ActionType;
  target: ObjectiveTarget;
  /** Display only — NEVER matched. */
  description: string;
  count: number;
  required: boolean;
}

export interface ActionData {
  /** sector number or port id, per action contract. */
  location?: string | number;
  amount?: number;
  metadata?: { commodity?: string; npcType?: string; targetId?: string };
}

/** Does this dispatched action advance this objective, and by how much? */
export function evaluateObjective(objective: EventObjective, actionType: ActionType, data: ActionData): number {
  if (objective.actionType !== actionType) return 0;
  const t = objective.target;
  const matches =
    t.kind === "any" ||
    (t.kind === "sector" && Number(data.location) === t.sectorNumber) ||
    (t.kind === "port" && String(data.location) === t.portId && (!t.commodity || data.metadata?.commodity === t.commodity)) ||
    (t.kind === "commodity" && data.metadata?.commodity === t.commodity) ||
    (t.kind === "npcType" && (data.metadata?.npcType ?? "").toUpperCase() === t.npcType.toUpperCase()) ||
    (t.kind === "player" && data.metadata?.targetId === t.playerId);
  if (!matches) return 0;
  return QUANTITY_ACTIONS.has(actionType) ? Math.max(0, Math.floor(data.amount ?? 0)) : 1;
}

export interface EventProgressState {
  progress: Record<string, number>;
  allRequiredComplete: boolean;
}

export function applyActionToProgress(
  objectives: EventObjective[],
  progress: Record<string, number>,
  actionType: ActionType,
  data: ActionData
): EventProgressState {
  const next: Record<string, number> = { ...progress };
  for (const objective of objectives) {
    const advance = evaluateObjective(objective, actionType, data);
    if (advance > 0) {
      next[objective.id] = Math.min(objective.count, (next[objective.id] ?? 0) + advance);
    }
  }
  const allRequiredComplete = objectives
    .filter((o) => o.required)
    .every((o) => (next[o.id] ?? 0) >= o.count);
  return { progress: next, allRequiredComplete };
}

// ---------------------------------------------------------------------------
// Rewards + the 3-tier item registry (C4)
// ---------------------------------------------------------------------------

export interface ItemGrant {
  itemId: string;
  quantity: number;
}

export interface EventRewards {
  credits: number;
  xp: number;
  turns: number;
  standing?: Partial<Record<"federation" | "pirate" | "guild", number>>;
  alignment?: number;
  items?: ItemGrant[];
  /**
   * Season insignia grant (earn-only flex — the GM events desk is the ONLY
   * distribution channel for the event-exclusive insignia). Registry key
   * from INSIGNIA_REGISTRY; dynamic families (npc_bane) are not grantable
   * here. Granted at claim, idempotent, burns with the season.
   */
  insigniaKey?: string;
}

export interface EventItemDef {
  id: string;
  name: string;
  tier: ItemTier;
  rarity: ItemRarity;
  activatable: boolean;
  effect:
    | { kind: "cosmetic"; slot: "title" | "badge"; value: string }
    | { kind: "grantTurns"; turns: number }
    | { kind: "booster"; stat: "xp" | "credit"; pct: number; hours: number }
    | { kind: "grantInventory"; itemKey: string; quantity: number }
    | { kind: "shipModule"; bonuses: Record<string, number> }
    | { kind: "shipHull"; bonuses: Record<string, number> };
}

/** The event-only registry (source: event-only — unbuyable, per the decision). */
export const EVENT_ITEM_REGISTRY: EventItemDef[] = [
  { id: "title_event_champion", name: "Event Champion", tier: "cosmetic", rarity: "legendary", activatable: false, effect: { kind: "cosmetic", slot: "title", value: "Event Champion" } },
  { id: "title_event_veteran", name: "Event Veteran", tier: "cosmetic", rarity: "uncommon", activatable: false, effect: { kind: "cosmetic", slot: "title", value: "Event Veteran" } },
  // Ship skins removed 2026-07-15 (hulls got signature abilities instead);
  // this rare badge backfills skin_nebula_drift's event-reward slot.
  { id: "badge_void_cartographer", name: "Void Cartographer", tier: "cosmetic", rarity: "rare", activatable: false, effect: { kind: "cosmetic", slot: "badge", value: "void_cartographer" } },
  { id: "badge_event_participant", name: "Event Participant", tier: "cosmetic", rarity: "common", activatable: false, effect: { kind: "cosmetic", slot: "badge", value: "event_participant" } },
  { id: "badge_event_winner", name: "Event Winner", tier: "cosmetic", rarity: "rare", activatable: false, effect: { kind: "cosmetic", slot: "badge", value: "event_winner" } },
  { id: "turn_pack_small", name: "Turn Pack (25)", tier: "consumable", rarity: "common", activatable: true, effect: { kind: "grantTurns", turns: 25 } },
  { id: "turn_pack_large", name: "Turn Pack (100)", tier: "consumable", rarity: "rare", activatable: true, effect: { kind: "grantTurns", turns: 100 } },
  { id: "booster_xp", name: "XP Booster", tier: "consumable", rarity: "uncommon", activatable: true, effect: { kind: "booster", stat: "xp", pct: 0.25, hours: 4 } },
  { id: "booster_credit", name: "Credit Booster", tier: "consumable", rarity: "uncommon", activatable: true, effect: { kind: "booster", stat: "credit", pct: 0.25, hours: 4 } },
  { id: "emergency_cloak", name: "Emergency Cloak", tier: "consumable", rarity: "uncommon", activatable: true, effect: { kind: "grantInventory", itemKey: "ship_cloaking_device", quantity: 1 } },
  { id: "module_overdrive", name: "Overdrive Module", tier: "permanent", rarity: "legendary", activatable: false, effect: { kind: "shipModule", bonuses: { attackPct: 0.12, fighters: 8, torps: 4 } } },
  { id: "hull_vanguard", name: "Vanguard Hull Plating", tier: "permanent", rarity: "legendary", activatable: false, effect: { kind: "shipHull", bonuses: { defensePct: 0.12, shields: 40, holds: 12 } } },
];

export function eventItem(itemId: string): EventItemDef | null {
  return EVENT_ITEM_REGISTRY.find((i) => i.id === itemId) ?? null;
}

/** Rarity ceilings by cadence: Adhoc < Daily < Season (the decision). */
export function rarityCeilingForCadence(cadence: EventCadence): ItemRarity {
  return cadence === "adhoc" ? "common" : cadence === "daily" ? "uncommon" : "legendary";
}

/** Cap-aware ABSOLUTE turn grant (port of legacy rewards.ts — never pushes above cap, never reduces over-cap). */
export function turnsAfterGrant(current: number, requested: number, maxDaily: number): number {
  return Math.min(current + requested, Math.max(current, maxDaily));
}

// ---------------------------------------------------------------------------
// Daily slate (13 templates; targets resolve without I/O by design)
// ---------------------------------------------------------------------------

export interface EventTemplate {
  key: string;
  title: string;
  description: string;
  tier: EventTier;
  objectives: Array<Omit<EventObjective, "id">>;
  rewards: EventRewards;
  /** Access gates (events spec: standing/alignment). */
  faction?: "federation" | "pirate";
  minStanding?: number;
  minAlignment?: number;
}

const obj = (
  actionType: ActionType,
  target: ObjectiveTarget,
  count: number,
  description: string
): Omit<EventObjective, "id"> => ({ actionType, target, count, description, required: true });

/** Events spec: a template's alignment reward stays inside ±ALIGNMENT_REWARD_MAX. */
export const ALIGNMENT_REWARD_MAX = 30;

/**
 * Alignment rewards (the LAWFUL RAMP). Missions are the main way a
 * law-abiding captain climbs toward Federation membership — everything else
 * lawful pays in trickles. Lawful templates (pirate hunting, bounty work,
 * honest hauling) pay +5..+15; underworld templates (contraband, raiding
 * traders/patrols) pay −5..−15; the standing-gated faction templates carry
 * the ±20..30 top of the band. Side-neutral templates (exploration, open
 * duelling) deliberately pay nothing.
 */
export const DAILY_TEMPLATES: EventTemplate[] = [
  { key: "trade-organics", title: "Organics Run", description: "Move organics through the market.", tier: "medium", objectives: [obj("trade_complete", { kind: "commodity", commodity: "organics" }, 10, "Sell 10 organics")], rewards: { credits: 6000, xp: 250, turns: 8, alignment: 5 } },
  { key: "trade-fuel", title: "Fuel Run", description: "Keep the lanes burning.", tier: "medium", objectives: [obj("trade_complete", { kind: "commodity", commodity: "fuel" }, 10, "Sell 10 fuel")], rewards: { credits: 6000, xp: 250, turns: 8, alignment: 5 } },
  { key: "trade-equipment", title: "Hardware Contract", description: "Equipment moves at a premium.", tier: "medium", objectives: [obj("trade_complete", { kind: "commodity", commodity: "equipment" }, 8, "Sell 8 equipment")], rewards: { credits: 6500, xp: 260, turns: 8, alignment: 5, items: [{ itemId: "booster_credit", quantity: 1 }] } },
  { key: "haul-organics", title: "Organics Haul", description: "Fill the holds.", tier: "easy", objectives: [obj("cargo_pickup", { kind: "commodity", commodity: "organics" }, 15, "Buy 15 organics")], rewards: { credits: 5000, xp: 220, turns: 7, alignment: 5 } },
  { key: "hunt-pirates", title: "Pirate Hunt", description: "The lanes need clearing.", tier: "hard", objectives: [obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 3, "Defeat 3 pirates")], rewards: { credits: 8000, xp: 300, turns: 10, alignment: 12, items: [{ itemId: "turn_pack_small", quantity: 1 }] } },
  { key: "cull-raiders", title: "Raider Cull", description: "Thin the raider packs.", tier: "hard", objectives: [obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 5, "Defeat 5 pirates")], rewards: { credits: 8000, xp: 300, turns: 10, alignment: 15, items: [{ itemId: "turn_pack_small", quantity: 1 }] } },
  { key: "raid-traders", title: "Convoy Raid", description: "Their cargo, your problem.", tier: "medium", objectives: [obj("npc_defeated", { kind: "npcType", npcType: "TRADER" }, 3, "Defeat 3 traders")], rewards: { credits: 7000, xp: 270, turns: 9, alignment: -10 } },
  { key: "duel-victor", title: "Duelist", description: "Prove it in open space.", tier: "hard", objectives: [obj("combat_victory", { kind: "any" }, 2, "Win 2 combats")], rewards: { credits: 8000, xp: 300, turns: 10, items: [{ itemId: "emergency_cloak", quantity: 1 }] } },
  { key: "bounty-board", title: "Bounty Board", description: "Heads roll, credits flow.", tier: "medium", objectives: [obj("bounty_collected", { kind: "any" }, 2, "Collect 2 bounties")], rewards: { credits: 7000, xp: 250, turns: 8, alignment: 8 } },
  { key: "bounty-spree", title: "Bounty Spree", description: "A hunter's day out.", tier: "hard", objectives: [obj("bounty_collected", { kind: "any" }, 4, "Collect 4 bounties")], rewards: { credits: 8000, xp: 280, turns: 10, alignment: 10 } },
  { key: "survey-run", title: "Survey Run", description: "Chart the nearby lanes.", tier: "easy", objectives: [obj("sector_visit", { kind: "any" }, 10, "Visit 10 sectors")], rewards: { credits: 4000, xp: 200, turns: 6 } },
  { key: "deep-survey", title: "Deep Survey", description: "Push the map's edges.", tier: "medium", objectives: [obj("sector_visit", { kind: "any" }, 15, "Visit 15 sectors")], rewards: { credits: 5000, xp: 230, turns: 7, items: [{ itemId: "booster_xp", quantity: 1 }] } },
  { key: "black-ledger", title: "The Black Ledger", description: "Move product. Quietly.", tier: "hard", objectives: [obj("contraband_sold", { kind: "any" }, 20, "Sell 20 contraband units")], rewards: { credits: 8000, xp: 300, turns: 10, alignment: -15 } },
  // Faction missions (factions spec §3/§4): MEMBER-tier by definition — the
  // access gate enforces side (±500) + standing ≥ 1,000; completions pay
  // standing (the decay garden) and count toward the war score (×3).
  { key: "fed-patrol-sweep", title: "Patrol Sweep", description: "High Command pays its members to pull the Syndicate's teeth.", tier: "hard", faction: "federation", objectives: [obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 4, "Defeat 4 pirates")], rewards: { credits: 9000, xp: 320, turns: 10, alignment: 25, standing: { federation: 100 } } },
  { key: "syndicate-toll", title: "The Syndicate's Toll", description: "The Syndicate pays its crews to bleed the Federation's lanes.", tier: "hard", faction: "pirate", objectives: [obj("npc_defeated", { kind: "npcType", npcType: "PATROL" }, 4, "Defeat 4 patrols")], rewards: { credits: 9000, xp: 320, turns: 10, alignment: -25, standing: { pirate: 100 } } },
];

// ---------------------------------------------------------------------------
// Daily rotation and level-band rewards
// ---------------------------------------------------------------------------

/** How many of the daily templates run each UTC day (#365: 6 of 15, rotating). */
export const DAILY_SLATE_SIZE = 6;

/** FNV-1a — a stable string → uint32 seed (pure; no ambient RNG). */
function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Deterministic Fisher–Yates over a mulberry32 stream seeded per galaxy. */
function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * The day's slate: `size` templates for (galaxy, UTC day), deterministic.
 *
 * - One EASY template every day (alternating through the easy pool) so a
 *   brand-new captain always has a mission they can finish — the first-hour
 *   checklist's "finish a mission and claim it" step depends on it.
 * - The rest walk a per-galaxy shuffled cycle of the non-easy templates in
 *   strides of (size − 1): with 13 others and 5 per day every template runs
 *   exactly 5 days in each 13 — rotation, never a lottery drought.
 * - Output keeps catalog order so the board reads the same way every day.
 */
export function dailySlate(templates: readonly EventTemplate[], galaxyId: string, day: string, size = DAILY_SLATE_SIZE): EventTemplate[] {
  if (templates.length <= size) return [...templates];
  const dayIndex = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
  const seed = hashSeed(galaxyId);
  const easy = seededShuffle(templates.filter((t) => t.tier === "easy"), seed);
  const others = seededShuffle(templates.filter((t) => t.tier !== "easy"), seed ^ 0x9e3779b9);
  const picked = new Set<EventTemplate>();
  if (easy.length > 0) picked.add(easy[dayIndex % easy.length]!);
  const stride = size - picked.size;
  const pool = others.length >= stride ? others : [...others, ...easy.filter((t) => !picked.has(t))];
  for (let i = 0; picked.size < size && i < pool.length; i++) {
    picked.add(pool[(((dayIndex * stride + i) % pool.length) + pool.length) % pool.length]!);
  }
  return templates.filter((t) => picked.has(t));
}

/** Daily mission credit bands (#365): ×1 at L1–20, ×2 at L21–50, ×3 at L51+. */
export const MISSION_REWARD_BANDS: ReadonlyArray<{ minLevel: number; multiplier: number }> = [
  { minLevel: 51, multiplier: 3 },
  { minLevel: 21, multiplier: 2 },
  { minLevel: 1, multiplier: 1 },
];

/**
 * Daily-mission CREDIT multiplier for a captain's level. Credits only: XP
 * already rides the curve, turns would fight the bank cap, and items /
 * standing / alignment are deeds, not pay.
 */
export function missionRewardMultiplier(level: number): number {
  return MISSION_REWARD_BANDS.find((b) => level >= b.minLevel)?.multiplier ?? 1;
}

// ---------------------------------------------------------------------------
// Season slate (7 arcs; legendaries EARNED, no lottery)
// ---------------------------------------------------------------------------

export const SEASON_TEMPLATES: EventTemplate[] = [
  {
    key: "muster", title: "The Muster", description: "Report in, get moving.", tier: "easy",
    objectives: [
      obj("trade_complete", { kind: "any" }, 50, "Sell 50 units"),
      obj("sector_visit", { kind: "any" }, 15, "Visit 15 sectors"),
      obj("combat_victory", { kind: "any" }, 2, "Win 2 combats"),
    ],
    rewards: { credits: 12_000, xp: 600, turns: 15, alignment: 5, items: [{ itemId: "badge_event_participant", quantity: 1 }, { itemId: "title_event_veteran", quantity: 1 }] },
  },
  {
    key: "magnates-ledger", title: "The Magnate's Ledger", description: "Volume is its own argument.", tier: "hard",
    objectives: [
      obj("trade_complete", { kind: "commodity", commodity: "organics" }, 1500, "Sell 1,500 organics"),
      obj("trade_complete", { kind: "commodity", commodity: "fuel" }, 1500, "Sell 1,500 fuel"),
      obj("trade_complete", { kind: "commodity", commodity: "equipment" }, 1000, "Sell 1,000 equipment"),
    ],
    rewards: { credits: 40_000, xp: 2000, turns: 30, alignment: 10, items: [{ itemId: "turn_pack_large", quantity: 1 }, { itemId: "booster_credit", quantity: 1 }] },
  },
  {
    key: "void-cartographer", title: "Void Cartographer", description: "See what nobody else has.", tier: "hard",
    objectives: [obj("sector_visit", { kind: "any" }, 200, "Visit 200 sectors")],
    rewards: { credits: 35_000, xp: 1800, turns: 30, items: [{ itemId: "badge_void_cartographer", quantity: 1 }, { itemId: "turn_pack_large", quantity: 1 }] },
  },
  {
    key: "proving-grounds", title: "Proving Grounds", description: "Iron sharpens iron.", tier: "hard",
    objectives: [
      obj("combat_victory", { kind: "any" }, 15, "Win 15 combats"),
      obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 20, "Defeat 20 pirates"),
      obj("bounty_collected", { kind: "any" }, 6, "Collect 6 bounties"),
    ],
    rewards: { credits: 45_000, xp: 2200, turns: 30, alignment: 15, items: [{ itemId: "badge_event_winner", quantity: 1 }, { itemId: "emergency_cloak", quantity: 1 }] },
  },
  {
    key: "overdrive-protocol", title: "Overdrive Protocol", description: "The module goes to whoever survives earning it.", tier: "elite",
    objectives: [
      obj("combat_victory", { kind: "any" }, 50, "Win 50 combats"),
      obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 75, "Defeat 75 pirates"),
      obj("bounty_collected", { kind: "any" }, 25, "Collect 25 bounties"),
    ],
    rewards: { credits: 80_000, xp: 4000, turns: 50, alignment: 20, items: [{ itemId: "module_overdrive", quantity: 1 }] },
  },
  {
    key: "vanguard-commission", title: "The Vanguard Commission", description: "Build the fleet's backbone.", tier: "elite",
    objectives: [
      obj("trade_complete", { kind: "commodity", commodity: "organics" }, 4000, "Sell 4,000 organics"),
      obj("trade_complete", { kind: "commodity", commodity: "fuel" }, 4000, "Sell 4,000 fuel"),
      obj("trade_complete", { kind: "commodity", commodity: "equipment" }, 2500, "Sell 2,500 equipment"),
      obj("sector_visit", { kind: "any" }, 300, "Visit 300 sectors"),
    ],
    rewards: { credits: 80_000, xp: 4000, turns: 50, alignment: 15, items: [{ itemId: "hull_vanguard", quantity: 1 }] },
  },
  {
    key: "champions-gauntlet", title: "The Champion's Gauntlet", description: "Everything. All season. All of it.", tier: "elite",
    objectives: [
      obj("combat_victory", { kind: "any" }, 60, "Win 60 combats"),
      obj("trade_complete", { kind: "any" }, 8000, "Sell 8,000 units"),
      obj("sector_visit", { kind: "any" }, 400, "Visit 400 sectors"),
      obj("bounty_collected", { kind: "any" }, 25, "Collect 25 bounties"),
    ],
    rewards: { credits: 100_000, xp: 5000, turns: 60, items: [{ itemId: "title_event_champion", quantity: 1 }, { itemId: "turn_pack_large", quantity: 1 }] },
  },
  // Elite faction arcs (factions spec §4): the access gate adds |align| ≥ 750
  // on top of the member gate. C8 lore hooks land with the lore bible.
  {
    key: "high-commands-charge", title: "High Command's Charge", description: "The war needs officers, not passengers.", tier: "elite", faction: "federation",
    objectives: [
      obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 25, "Defeat 25 pirates"),
      obj("bounty_collected", { kind: "any" }, 10, "Collect 10 bounties"),
    ],
    rewards: { credits: 45_000, xp: 1800, turns: 20, alignment: 30, standing: { federation: 400 } },
  },
  {
    key: "black-flag-council", title: "The Black Flag Council", description: "A seat at the table is taken, never given.", tier: "elite", faction: "pirate",
    objectives: [
      obj("npc_defeated", { kind: "npcType", npcType: "PATROL" }, 25, "Defeat 25 patrols"),
      obj("contraband_sold", { kind: "any" }, 100, "Move 100 contraband units"),
    ],
    rewards: { credits: 45_000, xp: 1800, turns: 20, alignment: -30, standing: { pirate: 400 } },
  },
];

/** Template objectives get stable ids (`o1`, `o2`, …). */
export function instantiateObjectives(template: EventTemplate): EventObjective[] {
  return template.objectives.map((o, i) => ({ ...o, id: `o${i + 1}` }));
}

export function validateEventTemplates(templates: EventTemplate[]): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  for (const t of templates) {
    if (keys.has(t.key)) errors.push(`events: duplicate template ${t.key}`);
    keys.add(t.key);
    for (const o of t.objectives) {
      if (!TARGET_KINDS_BY_ACTION[o.actionType]?.includes(o.target.kind)) {
        errors.push(`events ${t.key}: ${o.actionType} cannot target ${o.target.kind}`);
      }
      if (o.count < 1) errors.push(`events ${t.key}: count < 1`);
    }
    for (const grant of t.rewards.items ?? []) {
      if (!eventItem(grant.itemId)) errors.push(`events ${t.key}: unknown item ${grant.itemId}`);
    }
    if (t.rewards.alignment !== undefined) {
      const a = t.rewards.alignment;
      if (!Number.isFinite(a) || Math.abs(a) > ALIGNMENT_REWARD_MAX) {
        errors.push(`events ${t.key}: alignment reward ${a} outside ±${ALIGNMENT_REWARD_MAX}`);
      }
    }
    if (t.rewards.insigniaKey !== undefined) {
      const def = INSIGNIA_REGISTRY.find((d) => d.key === t.rewards.insigniaKey);
      if (!def) errors.push(`events ${t.key}: unknown insignia ${t.rewards.insigniaKey}`);
      else if (def.dynamic) errors.push(`events ${t.key}: dynamic insignia ${def.key} cannot be a template reward`);
      else if (def.permanent) errors.push(`events ${t.key}: founder insignia ${def.key} is bestowed only by the founder, never an event reward`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Permanent-item equip effects (the #1111 equivalent) — the single source of
// truth for how equipped legendaries alter effective stats.
// ---------------------------------------------------------------------------

export const PERMANENT_EQUIP_SLOTS = 3;

export interface EquippedBonuses {
  fighters: number;
  shields: number;
  torps: number;
  holds: number;
  attackPct: number;
  defensePct: number;
}

export function sumEquippedBonuses(equippedItemIds: string[]): EquippedBonuses {
  const total: EquippedBonuses = { fighters: 0, shields: 0, torps: 0, holds: 0, attackPct: 0, defensePct: 0 };
  for (const id of equippedItemIds) {
    const item = eventItem(id);
    if (!item || item.tier !== "permanent") continue;
    if (item.effect.kind === "shipModule" || item.effect.kind === "shipHull") {
      const b = item.effect.bonuses;
      total.fighters += b.fighters ?? 0;
      total.shields += b.shields ?? 0;
      total.torps += b.torps ?? 0;
      total.holds += b.holds ?? 0;
      total.attackPct += b.attackPct ?? 0;
      total.defensePct += b.defensePct ?? 0;
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// GM adhoc templates (missions spec §3) — the validated shapes the console
// spins up on demand. Config-overridable (game_config events/event_templates);
// these are the launch defaults. NEVER free-form prose — same objective
// blocks as everything else.
// ---------------------------------------------------------------------------

export const ADHOC_TEMPLATES: EventTemplate[] = [
  {
    key: "invasion", title: "Invasion!", description: "Hostiles pouring in — clear the lanes.", tier: "hard",
    objectives: [obj("npc_defeated", { kind: "npcType", npcType: "PIRATE" }, 8, "Defeat 8 pirates")],
    rewards: { credits: 15_000, xp: 600, turns: 12, alignment: 15, items: [{ itemId: "turn_pack_small", quantity: 1 }] },
  },
  {
    key: "counter-offensive", title: "Counter-Offensive", description: "The Syndicate strikes back.", tier: "hard",
    objectives: [obj("npc_defeated", { kind: "npcType", npcType: "PATROL" }, 8, "Defeat 8 patrols")],
    rewards: { credits: 15_000, xp: 600, turns: 12, alignment: -15, items: [{ itemId: "turn_pack_small", quantity: 1 }] },
  },
  {
    key: "surprise-bounty", title: "Surprise Bounty Board", description: "Heads just got pricier.", tier: "medium",
    objectives: [obj("bounty_collected", { kind: "any" }, 3, "Collect 3 bounties")],
    rewards: { credits: 12_000, xp: 450, turns: 10, alignment: 8 },
  },
  {
    key: "trade-rush", title: "Trade Rush", description: "The market pays double attention.", tier: "medium",
    objectives: [obj("trade_complete", { kind: "any" }, 40, "Sell 40 units")],
    rewards: { credits: 10_000, xp: 400, turns: 10, alignment: 5, items: [{ itemId: "booster_credit", quantity: 1 }] },
  },
  {
    key: "exploration-sprint", title: "Exploration Sprint", description: "First one out the gate wins.", tier: "easy",
    objectives: [obj("sector_visit", { kind: "any" }, 12, "Visit 12 sectors")],
    rewards: { credits: 6_000, xp: 300, turns: 8, items: [{ itemId: "booster_xp", quantity: 1 }] },
  },
  {
    key: "smugglers-moon", title: "Smuggler's Moon", description: "The shadows are generous tonight.", tier: "hard",
    objectives: [obj("contraband_sold", { kind: "any" }, 20, "Move 20 contraband units")],
    rewards: { credits: 18_000, xp: 700, turns: 12, alignment: -15 },
  },
];

export interface EventTemplateCatalog {
  adhoc: EventTemplate[];
  season: EventTemplate[];
}

export const DEFAULT_EVENT_TEMPLATE_CATALOG: EventTemplateCatalog = {
  adhoc: ADHOC_TEMPLATES,
  season: SEASON_TEMPLATES,
};

export function validateEventTemplateCatalog(catalog: EventTemplateCatalog): string[] {
  if (!Array.isArray(catalog.adhoc) || !Array.isArray(catalog.season)) {
    return ["event_templates: catalog must carry adhoc[] and season[]"];
  }
  return [...validateEventTemplates(catalog.adhoc), ...validateEventTemplates(catalog.season)];
}

/** Invariant 5: permanent-tier items are SEASON-cadence exclusives. */
export function templatePermanentItems(template: EventTemplate): string[] {
  return (template.rewards.items ?? [])
    .map((g) => EVENT_ITEM_REGISTRY.find((i) => i.id === g.itemId))
    .filter((i): i is EventItemDef => !!i && i.tier === "permanent")
    .map((i) => i.id);
}
