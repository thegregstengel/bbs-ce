/**
 * The NEXT-SEASON ruleset (W4: #384 #385 #387 #388) — everything here is
 * switched by fields PINNED onto a galaxy's `progression` row when its
 * season is created (`pinSeasonProgression`, @bbs/jobs). A galaxy whose
 * stored row lacks a field keeps today's behaviour, bit for bit: the live
 * season (AstraPrime, pinned 2026-08-18) has none of them.
 *
 * - #384 trade XP: `tradeXpMode: "profit"` pays realised profit ÷ 250 on the
 *   SELL leg only (absent = "volume": subtotal ÷ 500 on both legs).
 * - #385 straggler gates: tech hub, mercenaries, minelaying and chat join
 *   the pinned gate table ({@link NEXT_SEASON_GATES}); absent = each
 *   module's own config value (techhub catalog, mercenaries tiers,
 *   planet_config.defense.layLevelGate, meta_social chat.minLevelToPost).
 * - #387 epic scaling: `epicScaling` (goals.ts reads it).
 * - #388 ladder: the divisor solved from the previous season's MEASURED
 *   XP/turn × turns/day so the median captain reaches the cap at
 *   {@link LADDER_CAP_TARGET_FRACTION} of the season ({@link planSeasonLadder}).
 *
 * Pure: the measurement reads live in @bbs/jobs.
 */
import { DEFAULT_PROGRESSION_CONFIG, divisorForSeason, xpForLevel, type LevelGate, type ProgressionConfig } from "./progression.js";
import type { TechhubCatalog } from "./techhub.js";
import type { MercenariesConfig } from "./mercenaries.js";
import type { ChatConfig } from "./social.js";

// ---------------------------------------------------------------------------
// #384 — trade XP
// ---------------------------------------------------------------------------

export type TradeXpMode = "volume" | "profit";
export const TRADE_XP_MODES: readonly TradeXpMode[] = ["volume", "profit"];

/** v1 volume rule: floor(leg subtotal / 500), both legs. The legacy default. */
export const TRADE_XP_VOLUME_DIVISOR = 500;
/** Profit-based trade XP: floor(realised profit / 250), sell leg only. */
export const TRADE_XP_PROFIT_DIVISOR = 250;

/** One-path accessor: anything but an explicit "profit" is the legacy volume rule. */
export function tradeXpModeOf(config: Pick<ProgressionConfig, "tradeXpMode">): TradeXpMode {
  return config.tradeXpMode === "profit" ? "profit" : "volume";
}

export interface TradeLegXpInput {
  side: "buy" | "sell";
  /** Pre-tax leg value (port trades: totals.subtotal; NPC trader deals: the deal total). */
  subtotal: number;
  /** Sell legs: proceeds − cost basis (avgCost × units). Negative = a loss. */
  profit?: number;
  /**
   * Sell legs: false when the lot has NO recorded cost basis (#491 — see
   * `hasCostBasis`). Profit mode then pays nothing rather than XP on the
   * whole sale price. Omitted = known (every pre-#491 caller).
   */
  costBasisKnown?: boolean;
}

/**
 * Whether a cargo lot carries a real cost basis (#491). A purchase always
 * records avgCost ≥ 1 (unit prices floor at 1 credit), so avgCost 0 means
 * the basis is UNKNOWN, not free: goods that entered the hold before the
 * cost-basis column (0040), roadside NPC-trader buys under the volume rule
 * (which never blended a basis), loot, salvage, gifts and pre-storageCost
 * planet withdrawals. A galaxy switched to profit-mode trade XP mid-season
 * must not pay XP on the whole sale price of those lots.
 */
export function hasCostBasis(avgCost: number): boolean {
  return avgCost > 0;
}

/**
 * THE trade-leg XP base (pre-weight; awardXp applies weight/multipliers).
 * Profit mode pays nothing on a buy and nothing on a loss — which is what
 * closes the same-port buy/sell XP loop: buying then dumping at one port
 * realises a LOSS (the spread + tax), so it earns zero. A lot with no
 * recorded cost basis (`costBasisKnown: false`) also earns zero (#491).
 */
export function tradeLegXpBase(config: Pick<ProgressionConfig, "tradeXpMode">, leg: TradeLegXpInput): number {
  if (tradeXpModeOf(config) === "volume") return Math.floor(Math.max(0, leg.subtotal) / TRADE_XP_VOLUME_DIVISOR);
  if (leg.side !== "sell") return 0;
  if (leg.costBasisKnown === false) return 0;
  return Math.floor(Math.max(0, leg.profit ?? 0) / TRADE_XP_PROFIT_DIVISOR);
}

// ---------------------------------------------------------------------------
// #385 — straggler gates under the pinned table
// ---------------------------------------------------------------------------

/** Gate kinds the next-season table adds (the existing kinds are unchanged). */
export const TECH_MODULE_GATE_KIND = "tech_module";
export const MERCENARY_GATE_KIND = "mercenary";
export const LAY_MINES_GATE: Pick<LevelGate, "contentKind" | "contentKey"> = { contentKind: "action", contentKey: "planet_lay_mines" };
export const CHAT_POST_GATE: Pick<LevelGate, "contentKind" | "contentKey"> = { contentKind: "action", contentKey: "chat_post" };

/**
 * Remap for the 100-level ladder: tech hub L9-35, mercenaries L9/23/43,
 * minelaying L19, chat L3. Tech modules keep their relative order: the L5-15
 * band maps linearly onto L9-35 (L' = 9 + (L-5) * 2.6, rounded), so the first
 * module lands with the T2 hull and the faction exclusives with the citadel.
 */
export const NEXT_SEASON_GATES: readonly LevelGate[] = [
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "cargo_compressors", minLevel: 9 }, // was 5
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "shield_booster", minLevel: 12 }, // was 6
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "attack_systems", minLevel: 17 }, // was 8
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "armor_plating", minLevel: 17 }, // was 8
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "combat_ai", minLevel: 22 }, // was 10
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "warp_optimizer", minLevel: 27 }, // was 12
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "advanced_sensors", minLevel: 27 }, // was 12
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "stealth_plating", minLevel: 35 }, // was 15
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "patrol_transponder", minLevel: 35 }, // was 15
  { contentKind: TECH_MODULE_GATE_KIND, contentKey: "false_manifest", minLevel: 35 }, // was 15
  { contentKind: MERCENARY_GATE_KIND, contentKey: "escort_wing", minLevel: 9 }, // was 5
  { contentKind: MERCENARY_GATE_KIND, contentKey: "veteran_wing", minLevel: 23 }, // was 12
  { contentKind: MERCENARY_GATE_KIND, contentKey: "elite_wing", minLevel: 43 }, // was 22
  { ...LAY_MINES_GATE, minLevel: 19 }, // was planet_config.defense.layLevelGate 8
  { ...CHAT_POST_GATE, minLevel: 3 }, // was meta_social chat.minLevelToPost 5
];

/** The gate table a NEW season pins: the shipped spine plus the next-season additions. */
export function nextSeasonGates(): LevelGate[] {
  const extra = new Set(NEXT_SEASON_GATES.map((g) => `${g.contentKind}:${g.contentKey}`));
  return [
    ...DEFAULT_PROGRESSION_CONFIG.gates.filter((g) => !extra.has(`${g.contentKind}:${g.contentKey}`)),
    ...NEXT_SEASON_GATES.map((g) => ({ ...g })),
  ];
}

/**
 * A gate the galaxy's row PINS, or undefined. Unlike `gateFor` (absent =
 * L1, fail-open), absence here means "this season predates the pin — use
 * the module's own level", which is how the live galaxy stays unchanged.
 */
export function pinnedGateOf(config: Pick<ProgressionConfig, "gates">, contentKind: string, contentKey: string): number | undefined {
  return config.gates.find((g) => g.contentKind === contentKind && g.contentKey === contentKey)?.minLevel;
}

/** The tech hub catalog with this season's pinned module gates laid over it. */
export function techhubWithSeasonGates(catalog: TechhubCatalog, progression: Pick<ProgressionConfig, "gates">): TechhubCatalog {
  return {
    ...catalog,
    modules: catalog.modules.map((m) => {
      const pinned = pinnedGateOf(progression, TECH_MODULE_GATE_KIND, m.key);
      return pinned === undefined ? m : { ...m, minLevel: pinned };
    }),
  };
}

/** The mercenaries config with this season's pinned tier gates laid over it. */
export function mercenariesWithSeasonGates(config: MercenariesConfig, progression: Pick<ProgressionConfig, "gates">): MercenariesConfig {
  return {
    ...config,
    tiers: config.tiers.map((t) => {
      const pinned = pinnedGateOf(progression, MERCENARY_GATE_KIND, t.key);
      return pinned === undefined ? t : { ...t, minLevel: pinned };
    }),
  };
}

/** The chat block with this season's pinned post gate laid over it. */
export function chatWithSeasonGate(chat: ChatConfig, progression: Pick<ProgressionConfig, "gates">): ChatConfig {
  const pinned = pinnedGateOf(progression, CHAT_POST_GATE.contentKind, CHAT_POST_GATE.contentKey);
  return pinned === undefined ? chat : { ...chat, minLevelToPost: pinned };
}

/** Planetary minelaying's level gate: the pinned one, else planet_config's. */
export function layMinesLevelGate(configured: number, progression: Pick<ProgressionConfig, "gates">): number {
  return pinnedGateOf(progression, LAY_MINES_GATE.contentKind, LAY_MINES_GATE.contentKey) ?? configured;
}

// ---------------------------------------------------------------------------
// #387 — epic scaling pin
// ---------------------------------------------------------------------------

/**
 * Pinned at season creation (absent = every epic threshold as written).
 * See goals.ts `epicScalingFactors` for how it is read.
 */
export interface EpicScalingPin {
  /** durationDays / 30 — the epic catalog was calibrated on a 30-day season. */
  seasonFactor: number;
  /** Active captains at which PvP requirements read as written. */
  populationReference: number;
  /** Lowest population factor (a near-empty galaxy still demands a real hunt). */
  populationFloor: number;
}

/** The epic catalog's calibration season length (goals.ts DEFAULT_EPIC_GOALS header). */
export const EPIC_CALIBRATION_DAYS = 30;
/** A full galaxy: the shipped default seat count. */
export const EPIC_REFERENCE_POPULATION = 100;
export const EPIC_POPULATION_FLOOR = 0.1;
/** "Active" for the population factor = earned any XP in this many days. */
export const EPIC_ACTIVE_WINDOW_DAYS = 7;

export function epicScalingForSeason(durationDays: number | null | undefined): EpicScalingPin {
  return {
    // Open-ended seasons have no length to scale by: read as calibrated.
    seasonFactor: durationDays && durationDays > 0 ? durationDays / EPIC_CALIBRATION_DAYS : 1,
    populationReference: EPIC_REFERENCE_POPULATION,
    populationFloor: EPIC_POPULATION_FLOOR,
  };
}

// ---------------------------------------------------------------------------
// #388 — the ladder from measured pace
// ---------------------------------------------------------------------------

/** Target pacing: the median captain reaches the level cap at ~80% of the season. */
export const LADDER_CAP_TARGET_FRACTION = 0.8;
/** Option C banked turns: 500 per 12h → at most 1,000 turns/day effective. */
export const MAX_EFFECTIVE_TURNS_PER_DAY = 1_000;
/** Fewer measured captains than this and the measurement is noise: fall back. */
export const LADDER_MIN_SAMPLE = 3;
/** A source season needs this many days of xp_daily telemetry to count. */
export const LADDER_MIN_DAYS = 7;

/**
 * Turn-spending procedures (game_log `action` paths) — the archetype proxy.
 * game_log records the action, not the turns it cost, so "turns/day" is
 * approximated as "turn-spending actions/day": warp (distance-priced) and
 * tesseract count as one action each. Keep in step with the spendTurns call
 * sites in apps/game/src/repos when a new turn-costing procedure ships.
 * Read by the console Pacing view AND the #388 ladder measurement.
 */
export const TURN_SPENDING_ACTIONS = [
  "nav.move",
  "nav.warp",
  "nav.scan",
  "nav.wormhole",
  "trade.buy",
  "trade.sell",
  "combat.initiate",
  "capture.attack",
  "capture.capture",
  "capture.raze",
  "fleet.strike",
  "ordnance.deploy",
  "ordnance.attack",
  "smuggling.buy",
  "smuggling.sell",
  "planets.attack",
  "planets.capture",
  "planets.claim",
  "planets.build",
  "planets.layMines",
  "npc.trade",
  "npc.rob",
  "diplomacy.trade",
  "diplomacy.rob",
] as const;

/** What the previous season measured (null fields = nothing usable). */
export interface MeasuredPace {
  sourceGalaxyId: string | null;
  /** Captains with at least one turn-spending action in the window. */
  measuredPlayers: number;
  /** Median over captains of (XP gained ÷ turn-spending actions). */
  medianXpPerTurn: number | null;
  /** Median over captains of turn-spending actions per calendar day since joining. */
  medianTurnsPerDay: number | null;
  /**
   * Share of the measured XP that came from trading. The source season may
   * have paid trade XP on a different rule (#384: volume → profit), so this
   * is the operator's cue for how far the measured pace may overstate the
   * next season's — shown in the console preview next to the override.
   */
  tradeXpShare?: number | null;
}

/** One captain's whole-season totals, as the measurement reads them. */
export interface PaceSample {
  /** XP gained (xp_daily) over the measured days. */
  xp: number;
  /** The trade-source part of `xp` (optional; feeds tradeXpShare). */
  tradeXp?: number;
  /** Turn-spending actions (game_log) over the same days. */
  actions: number;
  /** Calendar days the captain was seated inside the window (join → leave/today). */
  days: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = (sorted.length - 1) / 2;
  return (sorted[Math.floor(mid)]! + sorted[Math.ceil(mid)]!) / 2;
}

/**
 * Pure aggregation behind the #388 measurement: captains who spent no turns
 * have no XP/turn to measure and are left out of BOTH medians (an idle seat
 * says nothing about how fast a played turn levels you).
 */
export function measurePace(sourceGalaxyId: string | null, samples: readonly PaceSample[]): MeasuredPace {
  const played = samples.filter((s) => s.actions > 0 && s.days > 0);
  const totalXp = played.reduce((sum, s) => sum + Math.max(0, s.xp), 0);
  const tradeXp = played.reduce((sum, s) => sum + Math.max(0, s.tradeXp ?? 0), 0);
  return {
    sourceGalaxyId,
    measuredPlayers: played.length,
    medianXpPerTurn: median(played.map((s) => Math.max(0, s.xp) / s.actions)),
    medianTurnsPerDay: median(played.map((s) => s.actions / s.days)),
    tradeXpShare: totalXp > 0 ? tradeXp / totalXp : null,
  };
}

/** Recorded on the pinned row: where this season's divisor came from. */
export interface LadderPin {
  source: "measured" | "fallback" | "override";
  capTargetFraction: number;
  sourceGalaxyId: string | null;
  measuredPlayers: number;
  medianXpPerTurn: number | null;
  /** Measured turns/day after the {@link MAX_EFFECTIVE_TURNS_PER_DAY} cap. */
  turnsPerDay: number | null;
  /** Measured share of XP from trading (see MeasuredPace.tradeXpShare). */
  tradeXpShare: number | null;
}

export interface SeasonLadderPlan {
  ladder: LadderPin;
  referenceXpPerDay: number;
  /** Season length in weeks the pin records (the full season — not the cap target). */
  targetCompletionWeeks: number;
  divisor: number;
  maxLevel: number;
  capXp: number;
  /** Day the reference (median) captain reaches the cap. */
  projectedCapDay: number;
  durationDays: number;
}

/**
 * THE ladder solver for a new season — the console preview and the create
 * path both call it, so what the operator saw is what gets pinned.
 *
 * referenceXpPerDay = median XP/turn × min(median turns/day, 1,000); the
 * divisor puts the cap at `capTargetFraction` of the season at that pace.
 * No usable measurement → the shipped 4,500/day reference.
 */
export function planSeasonLadder(input: {
  pace: MeasuredPace | null;
  /** Null/0 = open-ended: plans against the shipped 12-week reference window. */
  durationDays: number | null | undefined;
  fallbackXpPerDay?: number;
  capTargetFraction?: number;
  divisorOverride?: number | null;
  maxLevel?: number;
}): SeasonLadderPlan {
  const maxLevel = input.maxLevel ?? DEFAULT_PROGRESSION_CONFIG.curve.maxLevel ?? 100;
  const capTargetFraction = input.capTargetFraction ?? LADDER_CAP_TARGET_FRACTION;
  const durationDays =
    input.durationDays && input.durationDays > 0 ? input.durationDays : DEFAULT_PROGRESSION_CONFIG.targetCompletionWeeks * 7;
  const pace = input.pace;
  const usable =
    pace !== null &&
    pace.measuredPlayers >= LADDER_MIN_SAMPLE &&
    pace.medianXpPerTurn !== null &&
    pace.medianXpPerTurn > 0 &&
    pace.medianTurnsPerDay !== null &&
    pace.medianTurnsPerDay > 0;
  const turnsPerDay = usable ? Math.min(pace!.medianTurnsPerDay!, MAX_EFFECTIVE_TURNS_PER_DAY) : null;
  const referenceXpPerDay = usable
    ? Math.max(1, Math.round(pace!.medianXpPerTurn! * turnsPerDay!))
    : (input.fallbackXpPerDay ?? DEFAULT_PROGRESSION_CONFIG.referenceXpPerDay);
  const override = input.divisorOverride !== undefined && input.divisorOverride !== null && input.divisorOverride > 0;
  const divisor = override
    ? input.divisorOverride!
    : divisorForSeason(referenceXpPerDay, (durationDays * capTargetFraction) / 7, maxLevel);
  const capXp = xpForLevel(maxLevel, { divisor, maxLevel });
  return {
    ladder: {
      source: override ? "override" : usable ? "measured" : "fallback",
      capTargetFraction,
      sourceGalaxyId: pace?.sourceGalaxyId ?? null,
      measuredPlayers: pace?.measuredPlayers ?? 0,
      medianXpPerTurn: usable ? pace!.medianXpPerTurn : null,
      turnsPerDay,
      tradeXpShare: pace?.tradeXpShare ?? null,
    },
    referenceXpPerDay,
    targetCompletionWeeks: durationDays / 7,
    divisor,
    maxLevel,
    capXp,
    projectedCapDay: Math.round((capXp / referenceXpPerDay) * 10) / 10,
    durationDays,
  };
}
