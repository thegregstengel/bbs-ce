/**
 * Goals & streaks — missions spec §4 (design review C5 TUNE).
 *
 * Streaks: account-level presence counter. A streak day = any day with at
 * least one turn-spending action (NOT v1's full-depletion trigger). UTC day
 * windows with v1's grace mechanic: one missed day per streak forgiven.
 * Milestone rewards are seasonal (claims need an active enrollment); the
 * COUNT survives season boundaries — presence is not a mechanical carryover,
 * the payouts are.
 *
 * Goals: SEASON-scoped Bronze/Silver/Gold ladders (v1's cross-season
 * achievements would violate the no-mechanical-carryover doctrine). The
 * catalog is config data; progress rides the events dispatcher.
 */
import type { EpicScalingPin } from "./season-ruleset.js";
import { QUANTITY_ACTIONS, TARGET_KINDS_BY_ACTION, type ActionType, type ObjectiveTarget } from "./events.js";

// ---------------------------------------------------------------------------
// Streaks
// ---------------------------------------------------------------------------

export interface StreakMilestone {
  day: number;
  credits: number;
  xp: number;
  turns: number;
  label: string;
}

export interface StreaksConfig {
  /** Consecutive missed days forgiven per streak (v1 grace mechanic). */
  graceDays: number;
  milestones: StreakMilestone[];
}

/** v1 values, C5 tune applied: turn grants extended beyond day-7. */
export const DEFAULT_STREAKS_CONFIG: StreaksConfig = {
  graceDays: 1,
  milestones: [
    { day: 3, credits: 1_000, xp: 50, turns: 0, label: "3-Day Streak" },
    { day: 7, credits: 5_000, xp: 200, turns: 5, label: "7-Day Streak" },
    { day: 14, credits: 10_000, xp: 500, turns: 10, label: "14-Day Streak" },
    { day: 30, credits: 25_000, xp: 1_000, turns: 20, label: "30-Day Streak" },
  ],
};

export function validateStreaksConfig(config: StreaksConfig): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(config.graceDays) || config.graceDays < 0 || config.graceDays > 3) {
    errors.push(`streaks: graceDays must be an integer 0–3 (got ${config.graceDays})`);
  }
  if (!Array.isArray(config.milestones) || config.milestones.length === 0) {
    errors.push("streaks: milestones must be a non-empty array");
    return errors;
  }
  let prevDay = 0;
  for (const m of config.milestones) {
    if (!Number.isInteger(m.day) || m.day <= prevDay) errors.push(`streaks: milestone days must be strictly increasing (got ${m.day} after ${prevDay})`);
    prevDay = m.day;
    for (const [field, v] of [["credits", m.credits], ["xp", m.xp], ["turns", m.turns]] as const) {
      if (!Number.isInteger(v) || v < 0) errors.push(`streaks: milestone day ${m.day} ${field} must be a non-negative integer`);
    }
  }
  return errors;
}

export interface StreakState {
  count: number;
  bestStreak: number;
  /** UTC "YYYY-MM-DD" of the last counted action day; null = never. */
  lastActionDay: string | null;
  graceUsed: boolean;
}

/** UTC calendar day of a Date, "YYYY-MM-DD". */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function dayDiff(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000);
}

/**
 * Advance a streak for an action on `today` (UTC day string). Pure.
 * Same day → unchanged. Next day → +1 (grace flag clears). A gap within
 * graceDays → +1 with the grace consumed. Bigger gap → reset to 1.
 */
export function advanceStreak(
  state: StreakState,
  today: string,
  config: StreaksConfig = DEFAULT_STREAKS_CONFIG
): { state: StreakState; changed: boolean } {
  if (state.lastActionDay === today) return { state, changed: false };
  let count: number;
  let graceUsed: boolean;
  if (state.lastActionDay === null) {
    count = 1;
    graceUsed = false;
  } else {
    const gap = dayDiff(state.lastActionDay, today);
    if (gap <= 0) return { state, changed: false }; // clock skew — never regress
    if (gap === 1) {
      count = state.count + 1;
      graceUsed = false;
    } else if (gap - 1 <= config.graceDays && !state.graceUsed) {
      count = state.count + 1;
      graceUsed = true;
    } else {
      count = 1;
      graceUsed = false;
    }
  }
  return {
    state: { count, bestStreak: Math.max(state.bestStreak, count), lastActionDay: today, graceUsed },
    changed: true,
  };
}

/**
 * Turn-spending tRPC paths (missions spec §4): a streak day is a UTC day with
 * ≥1 successful mutation on one of these. THE one copy — the game's streak
 * writer and the season longestStreak back-fill (which replays game_log on
 * the same paths) both read it. Mirrors the turn-cost catalog (progression
 * §5): extend it when a new turn-costing procedure lands.
 *
 * Deliberately absent: navExtras.interactLandmark + ship.repair — they charge
 * turn_costs keys that DEFAULT TO 0. The set is static per path (it can't see
 * what a call actually spent), so listing them would count free actions
 * toward streaks. Revisit if a season prices them up.
 */
export const STREAK_ACTION_PATHS: readonly string[] = [
  "nav.move",
  "nav.warp",
  "nav.wormhole",
  "nav.scan",
  "trade.buy",
  "trade.sell",
  "combat.initiate",
  "capture.attack",
  "capture.capture",
  "capture.raze",
  "ordnance.deploy",
  "ordnance.attack",
  "smuggling.buy",
  "smuggling.sell",
  "fleet.strike",
  "planets.claim",
  "planets.build",
  "planets.attack",
  "planets.capture",
];

/**
 * Season Iron Will back-fill (#342). Replays `advanceStreak` over a player's
 * action days (UTC "YYYY-MM-DD", any order, duplicates fine) exactly as the
 * live writer would have, and returns the highest streak count reached ON or
 * AFTER `fromDay` (the season join day) — the same value the live writer
 * records as `players.stats.longestStreak` (max of the account streak at
 * each in-season action). Pure.
 */
export function replaySeasonLongestStreak(
  actionDays: readonly string[],
  fromDay: string,
  config: StreaksConfig = DEFAULT_STREAKS_CONFIG
): number {
  const days = [...new Set(actionDays)].sort();
  let state: StreakState = { count: 0, bestStreak: 0, lastActionDay: null, graceUsed: false };
  let best = 0;
  for (const day of days) {
    state = advanceStreak(state, day, config).state;
    if (day >= fromDay) best = Math.max(best, state.count);
  }
  return best;
}

/**
 * The streak as it stands RIGHT NOW — the READ-SIDE sibling of
 * `advanceStreak`. Pure.
 *
 * v2 evaluates streaks lazily on turn-spend instead of v1's nightly sweep,
 * so the stored row is only as fresh as the player's last action. Answering
 * `streaks.status` or gating `streaks.claim` off that row let a lapsed
 * player claim a milestone their streak no longer supports. This applies the
 * lapse WITHOUT recording an action: it never increments (nobody earns a day
 * by looking at the screen) and never resets a live streak — a player who
 * acted today, or acted yesterday and still has today to continue, is
 * untouched.
 *
 * Reset shape follows v1's `streakMaintenance`: count → 0, grace cleared,
 * `bestStreak` and the claim ledger preserved. Callers do NOT persist this —
 * the stored row stays the write side's business, so `advanceStreak`'s
 * "a reset clears claimed milestones" rule keeps working on the next action.
 *
 * Invariant (tested): `lapsed === true` exactly when an action on `today`
 * would restart the streak at 1.
 */
export function currentStreak(
  state: StreakState,
  today: string,
  config: StreaksConfig = DEFAULT_STREAKS_CONFIG
): { state: StreakState; lapsed: boolean } {
  if (state.lastActionDay === null || state.count <= 0) return { state, lapsed: false };
  const gap = dayDiff(state.lastActionDay, today);
  // Acted today (gap 0), or acted yesterday and today is still open (gap 1).
  // gap < 0 is clock skew — never regress on it.
  if (gap <= 1) return { state, lapsed: false };
  const missed = gap - 1;
  if (missed <= config.graceDays && !state.graceUsed) return { state, lapsed: false };
  return {
    state: { count: 0, bestStreak: state.bestStreak, lastActionDay: state.lastActionDay, graceUsed: false },
    lapsed: true,
  };
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

export type GoalTierName = "Bronze" | "Silver" | "Gold";

export interface GoalTierDef {
  name: GoalTierName;
  threshold: number;
  rewards: {
    credits: number;
    xp: number;
    standing?: Partial<Record<"federation" | "pirate" | "guild", number>>;
    /** Cosmetic — lands in the season cosmetics AND the lifetime trophy case. */
    title?: string;
  };
}

export interface GoalDef {
  id: string;
  title: string;
  description: string;
  category: "combat" | "trade" | "exploration" | "economy" | "piracy";
  actionType: ActionType;
  target: ObjectiveTarget;
  tiers: GoalTierDef[];
}

// ---------------------------------------------------------------------------
// Epic goals ("commissioned for the impossible").
// Standalone one-sided dedication ladders ABOVE the Bronze/Silver/Gold
// catalog: each claim grants ONE epic hull (grant-only, never sold), once
// per player per season. Requirements are compound (stat floors, standing
// floors, zero-bust conditions, per-galaxy exploration fractions), so they
// evaluate against the player row at read/claim time instead of riding the
// action-stream counters.
// ---------------------------------------------------------------------------

export type EpicRequirement =
  /**
   * `scaleBy` (#387, optional): what a pinned season scales `min` by. Absent
   * = by stat — {@link EPIC_POPULATION_STATS} scale by population, every
   * other stat by season length. Only seasons that PIN `epicScaling` scale.
   */
  | { kind: "stat"; stat: string; min: number; label: string; scaleBy?: EpicScaleBy }
  /** The stat must still be EXACTLY ZERO at claim time (e.g. contraband sale busts). */
  | { kind: "statZero"; stat: string; label: string }
  | { kind: "standing"; faction: "federation" | "pirate" | "guild"; min: number; label: string }
  /** sectorsExplored ≥ ceil(fraction × the galaxy's sectorCount) — computed per-galaxy. */
  | { kind: "exploredFraction"; fraction: number; label: string };

export interface EpicGoalDef {
  id: string;
  title: string;
  description: string;
  category: GoalDef["category"];
  /** The commissioned hull — must be an `epic` ship-catalog class (checked at claim). */
  shipClassKey: string;
  requirements: EpicRequirement[];
}

/** What epic requirements evaluate against — assembled by the caller from the player row + galaxy. */
export interface EpicEvalContext {
  stats: Record<string, number>;
  standing: Record<string, number>;
  sectorCount: number;
  /** #387: this season's scaling (absent = thresholds as written — every unpinned galaxy). */
  scaling?: EpicScalingFactors;
}

// ---------------------------------------------------------------------------
// #387 — epic scaling (next season only)
//
// The catalog below was calibrated on a 30-day season; a 180-day one made the
// cumulative counts 6x too easy. And the PvP rungs are bounded by OPPONENTS,
// not time: 50 Federation claims cannot be earned off ~19 captains (#383
// audit: best 0/50, bounty heads 3/100). So a pinned season scales:
//   - cumulative NON-PvP stats by seasonFactor (durationDays / 30);
//   - PvP stats by populationFactor only = clamp(active / reference, floor, 1).
//     Not ALSO by season length: the target pool is the binding constraint,
//     and the as-written 30-day number already sat out of reach across a
//     180-day season — stacking x6 on top would undo the fix;
//   - standing floors never (they are HOLD levels under 1%/day decay — the
//     equilibrium does not grow with the season), zero-bust conditions
//     never, explored fractions are already per-galaxy.
// Population is LIVE (captains who earned XP in the last 7 days) — it
// cannot be known at creation; the REFERENCE and FLOOR are what is pinned.
// ---------------------------------------------------------------------------

export type EpicScaleBy = "season" | "population" | "none";

/** Stats that need other captains to exist (a kill, a bounty head, a raid on someone's planet). */
export const EPIC_POPULATION_STATS: readonly string[] = [
  "federationClaimsRedeemed",
  "pirateClaimsRedeemed",
  "bountiesCollected",
  "totalBountyCreditsEarned",
  "planetRaids",
];

export interface EpicScalingFactors {
  seasonFactor: number;
  populationFactor: number;
}

/** The pinned rule read against today's active population; undefined = unscaled. */
export function epicScalingFactors(pin: EpicScalingPin | undefined, activePlayers: number): EpicScalingFactors | undefined {
  if (!pin) return undefined;
  const raw = pin.populationReference > 0 ? Math.max(0, activePlayers) / pin.populationReference : 1;
  return { seasonFactor: pin.seasonFactor, populationFactor: Math.min(1, Math.max(pin.populationFloor, raw)) };
}

export function epicScaleOf(req: Extract<EpicRequirement, { kind: "stat" }>): EpicScaleBy {
  return req.scaleBy ?? (EPIC_POPULATION_STATS.includes(req.stat) ? "population" : "season");
}

/** A stat requirement's floor under this season's scaling (ceil, never below 1). */
export function scaledEpicMin(req: Extract<EpicRequirement, { kind: "stat" }>, scaling: EpicScalingFactors | undefined): number {
  if (!scaling) return req.min;
  const scale = epicScaleOf(req);
  const factor = scale === "season" ? scaling.seasonFactor : scale === "population" ? scaling.populationFactor : 1;
  return Math.max(1, Math.ceil(req.min * factor));
}

const groupThousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The label with the scaled number swapped in (labels are authored with the as-written number). */
function scaledLabel(label: string, from: number, to: number): string {
  if (from === to) return label;
  const written = groupThousands(from);
  return label.includes(written) ? label.replace(written, groupThousands(to)) : `${label} (scaled: ${groupThousands(to)})`;
}

export interface EpicRequirementStatus {
  label: string;
  current: number;
  target: number;
  met: boolean;
}

export function epicRequirementStatus(req: EpicRequirement, ctx: EpicEvalContext): EpicRequirementStatus {
  switch (req.kind) {
    case "stat": {
      const current = Math.floor(ctx.stats[req.stat] ?? 0);
      const target = scaledEpicMin(req, ctx.scaling);
      return { label: scaledLabel(req.label, req.min, target), current, target, met: current >= target };
    }
    case "statZero": {
      const current = Math.floor(ctx.stats[req.stat] ?? 0);
      return { label: req.label, current, target: 0, met: current === 0 };
    }
    case "standing": {
      const current = Math.floor(ctx.standing[req.faction] ?? 0);
      return { label: req.label, current, target: req.min, met: current >= req.min };
    }
    case "exploredFraction": {
      const target = Math.ceil(req.fraction * Math.max(1, ctx.sectorCount));
      const current = Math.floor(ctx.stats.sectorsExplored ?? 0);
      return { label: req.label, current, target, met: current >= target };
    }
  }
}

export function epicGoalStatus(goal: EpicGoalDef, ctx: EpicEvalContext): { requirements: EpicRequirementStatus[]; completed: boolean } {
  const requirements = goal.requirements.map((r) => epicRequirementStatus(r, ctx));
  return { requirements, completed: requirements.every((r) => r.met) };
}

/**
 * Re-commissioning a lost epic: a captain who claimed a ladder and no longer
 * holds any hull of that epic's family (destroyed) may rebuild it once per
 * season per epic for this fee (a credits sink, ledger `epic_recommission`).
 * the tier its owner's level earns. Once-per-season is a DB unique index
 * (epic_recommissions: player × goal; a player row IS a season enrollment).
 * 250k = the T5 price, ~40% of a T6.
 */
export const EPIC_RECOMMISSION_FEE = 250_000;

/**
 * Launch epic ladders — thresholds are CONFIG (this catalog rides the same
 * `goals` game_config key). Calibrated "maybe one player per season" against
 * a 30-day, 250-turns/4h season (≈7,500 turns total; standings decay 1%/day
 * so a floor of S needs ~S/100 standing earned EVERY day, not banked once).
 */
export const DEFAULT_EPIC_GOALS: EpicGoalDef[] = [
  {
    id: "epic-federation-service",
    title: "Writ of the Council",
    description: "Serve the Federation past all reason. The Council commissions its own.",
    category: "combat",
    shipClassKey: "fss_writ_of_the_council",
    requirements: [
      // Each redeemed claim = a PvP win over a Federation-wanted captain,
      // cashed in person at Stardock. 50 in one season is a career.
      { kind: "stat", stat: "federationClaimsRedeemed", min: 50, label: "Redeem 50 Federation bounty claims" },
      // 2,500 = Commander; at 1%/day decay it takes ~125 standing of fresh
      // service per day to HOLD, not just touch.
      { kind: "standing", faction: "federation", min: 2_500, label: "Hold 2,500 Federation standing" },
    ],
  },
  {
    id: "epic-pirate-devotion",
    title: "The Crimson Covenant",
    description: "Burn enough of the lanes and the Syndicate builds you something to burn more.",
    category: "piracy",
    shipClassKey: "crimson_covenant",
    requirements: [
      { kind: "stat", stat: "planetRaids", min: 40, label: "Win 40 planet raids" },
      { kind: "stat", stat: "enemyPortCaptures", min: 20, label: "Capture 20 enemy ports" },
      { kind: "standing", faction: "pirate", min: 2_500, label: "Hold 2,500 Syndicate standing" },
    ],
  },
  {
    id: "epic-merchant-empire",
    title: "The Golden Ledger",
    description: "Volume beyond argument. The Guild commissions the deepest holds ever laid down.",
    category: "trade",
    shipClassKey: "golden_ledger",
    requirements: [
      // 4,000 legs at 1 turn each = over half of EVERY turn all season on
      // the trade button, before counting the moves between ports.
      { kind: "stat", stat: "tradesCompleted", min: 4_000, label: "Complete 4,000 trade legs" },
      // guildTradeLeg = +1/leg at 1%/day decay: an even 133 legs/day pace
      // converges to ≈3,450 by day 30 — 3,000 means never letting up.
      { kind: "standing", faction: "guild", min: 3_000, label: "Hold 3,000 Merchant Guild standing" },
    ],
  },
  {
    id: "epic-exploration",
    title: "The Cartographer's Dream",
    description: "Chart what nobody else will ever see. Four charts in five, corner to corner.",
    category: "exploration",
    shipClassKey: "cartographers_dream",
    requirements: [
      // Computed per-galaxy: a 500-sector map demands 400 UNIQUE sectors at
      // ~1 turn/hop — plus the dead-end backtracking the map itself charges.
      { kind: "exploredFraction", fraction: 0.8, label: "Explore 80% of the galaxy" },
    ],
  },
  {
    id: "epic-smuggling",
    title: "The Phantom Manifest",
    description: "Move a fortune through the shadows without one crate hitting a customs table.",
    category: "piracy",
    shipClassKey: "phantom_manifest",
    requirements: [
      { kind: "stat", stat: "contrabandSold", min: 7_500, label: "Sell 7,500 contraband units" },
      // ZERO sale-time busts all season: every premium sale is a fresh roll
      // of the detection dice — or a discipline of fence-only flat prices.
      { kind: "statZero", stat: "contrabandBusts", label: "Zero contraband sale busts" },
    ],
  },
  {
    id: "epic-bounty-hunting",
    title: "The Warrant",
    description: "One hundred heads and a million in blood money. The registry remembers.",
    category: "combat",
    shipClassKey: "the_warrant",
    requirements: [
      { kind: "stat", stat: "bountiesCollected", min: 100, label: "Collect 100 bounty heads" },
      { kind: "stat", stat: "totalBountyCreditsEarned", min: 1_000_000, label: "Earn 1,000,000 credits in bounties" },
    ],
  },
];

export interface GoalsCatalog {
  goals: GoalDef[];
  /** Epic ladders (optional — stored catalogs predating them get the defaults backfilled). */
  epicGoals?: EpicGoalDef[];
}

const TIER_ORDER: GoalTierName[] = ["Bronze", "Silver", "Gold"];

/** Launch catalog (missions spec §7.4 default: ~10 goals, v1 magnitudes). */
export const DEFAULT_GOALS_CATALOG: GoalsCatalog = {
  epicGoals: DEFAULT_EPIC_GOALS,
  goals: [
    {
      id: "trade-legs",
      title: "Merchant Prince",
      description: "Sell cargo units on the open market.",
      category: "trade",
      actionType: "trade_complete",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 50, rewards: { credits: 2_000, xp: 100 } },
        { name: "Silver", threshold: 250, rewards: { credits: 10_000, xp: 400, standing: { guild: 100 } } },
        { name: "Gold", threshold: 1_000, rewards: { credits: 50_000, xp: 1_500, title: "Merchant Prince" } },
      ],
    },
    {
      id: "cargo-mover",
      title: "Long Hauler",
      description: "Buy cargo units at the docks.",
      category: "trade",
      actionType: "cargo_pickup",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 100, rewards: { credits: 2_000, xp: 100 } },
        { name: "Silver", threshold: 500, rewards: { credits: 8_000, xp: 350 } },
        { name: "Gold", threshold: 2_000, rewards: { credits: 40_000, xp: 1_200, title: "Long Hauler" } },
      ],
    },
    {
      id: "pirate-scourge",
      title: "Scourge of Pirates",
      description: "Defeat pirate NPCs.",
      category: "combat",
      actionType: "npc_defeated",
      target: { kind: "npcType", npcType: "PIRATE" },
      tiers: [
        { name: "Bronze", threshold: 10, rewards: { credits: 3_000, xp: 150, standing: { federation: 50 } } },
        { name: "Silver", threshold: 40, rewards: { credits: 12_000, xp: 500, standing: { federation: 150 } } },
        { name: "Gold", threshold: 120, rewards: { credits: 60_000, xp: 1_800, title: "Pirate's Bane" } },
      ],
    },
    {
      id: "convoy-terror",
      title: "Terror of the Lanes",
      description: "Defeat trader NPCs.",
      category: "piracy",
      actionType: "npc_defeated",
      target: { kind: "npcType", npcType: "TRADER" },
      tiers: [
        { name: "Bronze", threshold: 10, rewards: { credits: 3_000, xp: 150, standing: { pirate: 50 } } },
        { name: "Silver", threshold: 40, rewards: { credits: 12_000, xp: 500, standing: { pirate: 150 } } },
        { name: "Gold", threshold: 120, rewards: { credits: 60_000, xp: 1_800, title: "Lane Terror" } },
      ],
    },
    {
      id: "duelist",
      title: "Duelist",
      description: "Win combats of any kind.",
      category: "combat",
      actionType: "combat_victory",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 5, rewards: { credits: 2_500, xp: 120 } },
        { name: "Silver", threshold: 25, rewards: { credits: 10_000, xp: 450 } },
        { name: "Gold", threshold: 100, rewards: { credits: 50_000, xp: 1_500, title: "Ace" } },
      ],
    },
    {
      id: "wayfarer",
      title: "Wayfarer",
      description: "Visit sectors.",
      category: "exploration",
      actionType: "sector_visit",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 50, rewards: { credits: 1_500, xp: 100 } },
        { name: "Silver", threshold: 200, rewards: { credits: 6_000, xp: 300 } },
        { name: "Gold", threshold: 600, rewards: { credits: 30_000, xp: 1_000, title: "Wayfarer" } },
      ],
    },
    {
      id: "bounty-hunter",
      title: "Bounty Hunter",
      description: "Collect bounties.",
      category: "combat",
      actionType: "bounty_collected",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 3, rewards: { credits: 3_000, xp: 150 } },
        { name: "Silver", threshold: 12, rewards: { credits: 12_000, xp: 500 } },
        { name: "Gold", threshold: 40, rewards: { credits: 60_000, xp: 1_800, title: "Headhunter" } },
      ],
    },
    {
      id: "colonist",
      title: "Colonist",
      description: "Claim planets.",
      category: "economy",
      actionType: "planet_claimed",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 1, rewards: { credits: 5_000, xp: 250 } },
        { name: "Silver", threshold: 3, rewards: { credits: 20_000, xp: 800 } },
        { name: "Gold", threshold: 6, rewards: { credits: 80_000, xp: 2_000, title: "Founder" } },
      ],
    },
    {
      id: "smuggler-runs",
      title: "Shadow Trader",
      description: "Move contraband units through the shadows.",
      category: "piracy",
      actionType: "contraband_sold",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 10, rewards: { credits: 4_000, xp: 200 } },
        { name: "Silver", threshold: 50, rewards: { credits: 16_000, xp: 600 } },
        { name: "Gold", threshold: 180, rewards: { credits: 70_000, xp: 2_000, title: "Shadow Baron" } },
      ],
    },
    {
      id: "banker",
      title: "Made of Money",
      description: "Bank deposited credits (running total).",
      category: "economy",
      actionType: "bank_deposit",
      target: { kind: "any" },
      tiers: [
        { name: "Bronze", threshold: 50_000, rewards: { credits: 2_000, xp: 100 } },
        { name: "Silver", threshold: 500_000, rewards: { credits: 10_000, xp: 400 } },
        { name: "Gold", threshold: 5_000_000, rewards: { credits: 50_000, xp: 1_500, title: "Magnate" } },
      ],
    },
  ],
};

export function validateGoalsCatalog(catalog: GoalsCatalog): string[] {
  const errors: string[] = [];
  if (!Array.isArray(catalog.goals)) return ["goals: catalog.goals must be an array"];
  const seen = new Set<string>();
  for (const goal of catalog.goals) {
    if (!goal.id || seen.has(goal.id)) errors.push(`goals: duplicate or missing id ${goal.id}`);
    seen.add(goal.id);
    if (!(goal.actionType in TARGET_KINDS_BY_ACTION)) {
      errors.push(`goals: ${goal.id} has unknown actionType ${goal.actionType}`);
      continue;
    }
    const allowedKinds = TARGET_KINDS_BY_ACTION[goal.actionType];
    if (!allowedKinds.includes(goal.target.kind)) {
      errors.push(`goals: ${goal.id} target kind ${goal.target.kind} invalid for ${goal.actionType}`);
    }
    if (!Array.isArray(goal.tiers) || goal.tiers.length === 0) {
      errors.push(`goals: ${goal.id} needs at least one tier`);
      continue;
    }
    let prevThreshold = 0;
    goal.tiers.forEach((tier, i) => {
      if (tier.name !== TIER_ORDER[i]) errors.push(`goals: ${goal.id} tiers must be Bronze→Silver→Gold in order`);
      if (!Number.isInteger(tier.threshold) || tier.threshold <= prevThreshold) {
        errors.push(`goals: ${goal.id} thresholds must be strictly increasing positive integers`);
      }
      prevThreshold = tier.threshold;
      if (!Number.isInteger(tier.rewards.credits) || tier.rewards.credits < 0) errors.push(`goals: ${goal.id} ${tier.name} credits invalid`);
      if (!Number.isInteger(tier.rewards.xp) || tier.rewards.xp < 0) errors.push(`goals: ${goal.id} ${tier.name} xp invalid`);
    });
  }
  // Epic ladders share the id namespace with the tier goals (one claim table).
  for (const epic of catalog.epicGoals ?? []) {
    if (!epic.id || seen.has(epic.id)) errors.push(`goals: duplicate or missing epic id ${epic.id}`);
    seen.add(epic.id);
    if (!epic.shipClassKey) errors.push(`goals: epic ${epic.id} needs a shipClassKey`);
    if (!Array.isArray(epic.requirements) || epic.requirements.length === 0) {
      errors.push(`goals: epic ${epic.id} needs at least one requirement`);
      continue;
    }
    for (const req of epic.requirements) {
      if (req.kind === "stat") {
        if (!req.stat || !Number.isInteger(req.min) || req.min < 1) errors.push(`goals: epic ${epic.id} stat requirement invalid`);
        if (req.scaleBy !== undefined && !["season", "population", "none"].includes(req.scaleBy)) {
          errors.push(`goals: epic ${epic.id} scaleBy must be season, population or none`);
        }
      } else if (req.kind === "statZero") {
        if (!req.stat) errors.push(`goals: epic ${epic.id} statZero requirement needs a stat`);
      } else if (req.kind === "standing") {
        if (!["federation", "pirate", "guild"].includes(req.faction) || !Number.isInteger(req.min) || req.min < 1) {
          errors.push(`goals: epic ${epic.id} standing requirement invalid`);
        }
      } else if (req.kind === "exploredFraction") {
        if (!(req.fraction > 0 && req.fraction <= 1)) errors.push(`goals: epic ${epic.id} exploredFraction must be in (0, 1]`);
      } else {
        errors.push(`goals: epic ${epic.id} has an unknown requirement kind`);
      }
      if (!(req as { label?: string }).label) errors.push(`goals: epic ${epic.id} requirements need labels`);
    }
  }
  return errors;
}

/** How much a dispatched action advances a goal (mirrors evaluateObjective). */
export function goalProgressDelta(
  goal: GoalDef,
  actionType: ActionType,
  data: { location?: string | number; amount?: number; metadata?: { commodity?: string; npcType?: string; targetId?: string } }
): number {
  if (goal.actionType !== actionType) return 0;
  const t = goal.target;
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
