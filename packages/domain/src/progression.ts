/**
 * XP → level curve. v1's fixed `sqrt(xp/100)+1`, parameterized so the curve
 * becomes season config (design A6: heavy progression spine — the unlock
 * table consumes `level`; curve shape must complete within a 12-week season).
 */

import type { EpicScalingPin, LadderPin, TradeXpMode } from "./season-ruleset.js";

export interface XpCurve {
  /** XP divisor (v1: 100). Larger = slower leveling. */
  divisor: number;
  /** Hard level cap (null = unbounded, v1 behavior). */
  maxLevel: number | null;
}

export const DEFAULT_XP_CURVE: XpCurve = { divisor: 100, maxLevel: null };

export function levelForXp(xp: number, curve: XpCurve = DEFAULT_XP_CURVE): number {
  const raw = Math.floor(Math.sqrt(Math.max(0, xp) / curve.divisor)) + 1;
  return curve.maxLevel === null ? raw : Math.min(curve.maxLevel, raw);
}

/** Minimum total XP required to reach `level`. Inverse of levelForXp. */
export function xpForLevel(level: number, curve: XpCurve = DEFAULT_XP_CURVE): number {
  if (level <= 1) return 0;
  return (level - 1) ** 2 * curve.divisor;
}

/** Content gate check (the spine): does `xp` clear a catalog min_level? */
export function meetsLevelGate(xp: number, minLevel: number, curve: XpCurve = DEFAULT_XP_CURVE): boolean {
  return levelForXp(xp, curve) >= minLevel;
}

// ---------------------------------------------------------------------------
// Progression spec v1.0 (signed 2026-07-08) — the heavy level spine.
// The unlock table IS the design (§4); the curve is validated to complete
// within the season (§7.1); every XP award flows through awardXp (§3).
// ---------------------------------------------------------------------------

export type XpSource = "exploration" | "trade" | "combat" | "missions" | "landmarks" | "goals" | "planets";

/**
 * Sources every stored progression config MUST weight. `planets` (added
 * 2026-09-22) is deliberately NOT here: live galaxies' stored rows predate
 * it and the load-path validator throws, so requiring it would 500 every
 * live galaxy. An absent weight reads as 1.0 in awardXp.
 */
export const REQUIRED_XP_SOURCES = ["exploration", "trade", "combat", "missions", "landmarks", "goals"] as const;
/** Every source, in display order — the telemetry CHECK mirrors this list. */
export const XP_SOURCES: readonly XpSource[] = [...REQUIRED_XP_SOURCES, "planets"];

export interface LevelGate {
  /** ship_tier | structure | action | upgrade */
  contentKind: string;
  contentKey: string;
  minLevel: number;
}

/** Legend step: every 100,000 XP past the level cap = +1 Legend. Display name is "Legend"; `paragon` is the internal identifier only so the +900 alignment tier keeps "Paragon". */
export const DEFAULT_PARAGON_XP_STEP = 100_000;

export interface ProgressionConfig {
  curve: XpCurve;
  /** §7.1 tuning assumptions, made explicit and testable. */
  referenceXpPerDay: number;
  targetCompletionWeeks: number;
  weights: Record<(typeof REQUIRED_XP_SOURCES)[number], number> & { planets?: number };
  gates: LevelGate[];
  /**
   * TRUE only on galaxy-scoped rows written by pinSeasonProgression — the
   * marker that this galaxy is a tuned-per-season (100-ladder) galaxy. The
   * ship-catalog reader keys gate DERIVATION on it: pinned galaxies get their
   * catalog XP gates recomputed from the ladder on THIS curve; legacy
   * galaxies (the pre-pinning live seasons, whose only row is global) keep
   * their stored absolutes verbatim, untouched mid-season.
   */
  seasonPinned?: boolean;
  /**
   * Share of a fight's XP the NON-winning side earns (2026-08-04 balance
   * ruling: 0 — an unbeatable boss was a steady XP faucet at 1 turn a pull).
   * OPTIONAL so configs seeded before it landed keep validating; readers go
   * through {@link lossXpMultiplierOf}.
   */
  lossXpMultiplier?: number;
  /**
   * Legend step (#348): every this-many XP past the level cap = +1 Legend
   * rank. COSMETIC only (prestige doctrine). OPTIONAL so live rows stored
   * before it landed keep validating; readers go through `paragonXpStepOf`
   * (ranks.ts) — absent reads the shipped 100,000.
   */
  paragonXpStep?: number;
  /**
   * NEXT-SEASON ruleset (W4, season-ruleset.ts) — written ONLY by
   * pinSeasonProgression at season creation; a row without them (the live
   * season) behaves exactly as before. Read through the accessors there.
   * #384: "profit" = realised profit ÷ 250 on the sell leg; absent = "volume".
   */
  tradeXpMode?: TradeXpMode;
  /** #387: epic thresholds scale with season length and population; absent = as written. */
  epicScaling?: EpicScalingPin;
  /** #388: provenance of the pinned divisor (measured pace / fallback / override). Informational. */
  ladder?: LadderPin;
}

/**
 * Spec §4 launch ladder, keyed on the shipped catalogs.
 *
 * THE 100-LADDER (proposal 2026-08-15, approved): `maxLevel` is 100 in every
 * season; `divisor` is the per-season pacing knob. Because
 * `xpForLevel(L) = (L-1)² × divisor`, a gate's position as a FRACTION of the
 * ladder — `(L-1)²/(maxLevel-1)²` — is divisor-independent. So tuning the
 * divisor per season moves every gate to the same percentage-through-season,
 * in a 30-day sprint and a 12-month grind alike. The content spine is
 * identical; only the pace differs.
 *
 * The gate levels below are the pre-100 ladder remapped by `L' = 1+(L-1)×99/49`
 * — the transform that PRESERVES each gate's fraction of the ladder. Keeping
 * the old levels against a 100 cap would have put every unlock in the game
 * inside the first 15% of a season.
 *
 * `divisor: 38` places L100 at ≈ the end of the shipped 12-week reference
 * season (9801 × 38 = 372,438 XP vs 4,500/day × 84 = 378,000).
 */
export const DEFAULT_PROGRESSION_CONFIG: ProgressionConfig = {
  curve: { divisor: 38, maxLevel: 100 },
  referenceXpPerDay: 4_500,
  targetCompletionWeeks: 12,
  weights: { exploration: 1, trade: 1, combat: 1, missions: 1, landmarks: 1, goals: 1, planets: 1 },
  gates: [
    { contentKind: "ship_tier", contentKey: "2", minLevel: 9 },
    { contentKind: "ship_tier", contentKey: "3", minLevel: 23 },
    { contentKind: "ship_tier", contentKey: "4", minLevel: 43 },
    { contentKind: "ship_tier", contentKey: "5", minLevel: 70 },
    // W3 #379: T6 sits above everything that exists. T7 is NOT a level gate —
    // it is the shared Legend unlock `hull.t7` (legend.ts; HULL_TIER_LEGEND_KEYS). Live galaxies'
    // stored rows predate this gate; hullTierGate falls back to it.
    { contentKind: "ship_tier", contentKey: "6", minLevel: 85 },
    { contentKind: "upgrade", contentKey: "tesseract", minLevel: 80 },
    { contentKind: "structure", contentKey: "factory", minLevel: 9 },
    { contentKind: "structure", contentKey: "shield", minLevel: 9 },
    { contentKind: "structure", contentKey: "barracks", minLevel: 23 },
    { contentKind: "structure", contentKey: "citadel", minLevel: 35 },
    { contentKind: "action", contentKey: "bounty_post", minLevel: 5 },
    { contentKind: "action", contentKey: "blackmarket_buy", minLevel: 5 },
    { contentKind: "action", contentKey: "corp_create", minLevel: 9 },
    { contentKind: "action", contentKey: "contraband_sell", minLevel: 15 },
    { contentKind: "action", contentKey: "planet_claim", minLevel: 19 },
    { contentKind: "action", contentKey: "fleet_join", minLevel: 19 },
    { contentKind: "action", contentKey: "port_siege", minLevel: 29 },
    { contentKind: "action", contentKey: "fleet_lead", minLevel: 29 },
    { contentKind: "action", contentKey: "starbase_build", minLevel: 51 },
  ],
  lossXpMultiplier: 0,
  paragonXpStep: DEFAULT_PARAGON_XP_STEP,
};

/** One-path accessor: losing pays nothing unless a season says otherwise. */
export function lossXpMultiplierOf(config: ProgressionConfig): number {
  const value = config.lossXpMultiplier;
  return typeof value === "number" && value >= 0 ? value : 0;
}

/**
 * STRUCTURAL validation — safe to run on the load path.
 *
 * `getProgressionConfig` re-validates on every cache miss and THROWS, so this
 * function runs against config rows already serving production. Anything it
 * rejects takes the game down for that galaxy. So it may only reject configs
 * that are genuinely UNUSABLE — a divisor of zero, a gate above the cap, a
 * missing source weight.
 *
 * Judgements about whether a season is well-PACED do not belong here: a
 * season that caps early is worth a conversation, never a 500. Those live in
 * {@link validateProgressionPacing}, which runs when config is WRITTEN.
 *
 * This split exists because the repo has already lost prod to a config that
 * failed a check at read time (CLAUDE.md, APP_CHECK_ENFORCE, 2026-08-04).
 */
export function validateProgressionConfig(config: ProgressionConfig): string[] {
  const errors: string[] = [];
  if (config.curve.divisor <= 0) errors.push("progression: divisor must be positive");
  const maxGate = Math.max(1, ...config.gates.map((g) => g.minLevel));
  if (config.curve.maxLevel !== null && maxGate > config.curve.maxLevel) {
    errors.push(`progression: gate L${maxGate} exceeds maxLevel ${config.curve.maxLevel}`);
  }
  // §7.4 monotonic tiers within a family (ship tiers ordered by numeric key).
  const tiers = config.gates
    .filter((g) => g.contentKind === "ship_tier")
    .sort((a, b) => Number(a.contentKey) - Number(b.contentKey));
  for (let i = 1; i < tiers.length; i++) {
    if (tiers[i]!.minLevel <= tiers[i - 1]!.minLevel) {
      errors.push(`progression: ship tier ${tiers[i]!.contentKey} gate must exceed tier ${tiers[i - 1]!.contentKey}`);
    }
  }
  for (const source of REQUIRED_XP_SOURCES) {
    if (!(source in config.weights)) errors.push(`progression: missing weight for ${source}`);
  }
  // Optional sources: absent is fine (reads 1.0); present must be usable.
  for (const source of XP_SOURCES) {
    const w = (config.weights as Record<string, unknown>)[source];
    if (w !== undefined && (typeof w !== "number" || !Number.isFinite(w) || w < 0)) {
      errors.push(`progression: weight for ${source} must be a number >= 0`);
    }
  }
  if (config.lossXpMultiplier !== undefined) {
    const m = config.lossXpMultiplier;
    if (typeof m !== "number" || m < 0 || m > 1) errors.push("progression: lossXpMultiplier must be in [0, 1]");
  }
  if (config.paragonXpStep !== undefined) {
    const step = config.paragonXpStep;
    if (typeof step !== "number" || !Number.isInteger(step) || step < 1) {
      errors.push("progression: paragonXpStep must be a positive integer");
    }
  }
  // W4 next-season fields: optional (live rows predate them); present must be usable.
  if (config.tradeXpMode !== undefined && config.tradeXpMode !== "volume" && config.tradeXpMode !== "profit") {
    errors.push('progression: tradeXpMode must be "volume" or "profit"');
  }
  if (config.epicScaling !== undefined) {
    const e = config.epicScaling as Partial<EpicScalingPin> | null;
    const pos = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
    if (!e || !pos(e.seasonFactor) || !pos(e.populationReference) || !pos(e.populationFloor) || (e.populationFloor as number) > 1) {
      errors.push("progression: epicScaling needs positive seasonFactor/populationReference and populationFloor in (0, 1]");
    }
  }
  return errors;
}

/**
 * PACING validation — the season-shape judgements. WRITE path only.
 *
 * These depend on `referenceXpPerDay` and `targetCompletionWeeks`, which are
 * assumptions about how a season will be played rather than facts about the
 * config's shape. A stored config that violates them is mis-tuned, not
 * corrupt — the game can and must keep serving it. Enforce at the moment
 * somebody authors a season, where the fix is one edit away.
 */
export function validateProgressionPacing(config: ProgressionConfig): string[] {
  const errors: string[] = [];
  const reachableXp = config.referenceXpPerDay * config.targetCompletionWeeks * 7;
  // §7.1 THE ladder-fits-season check: the highest gate must be reachable at
  // the reference play-rate inside the target window.
  const maxGate = Math.max(1, ...config.gates.map((g) => g.minLevel));
  const neededXp = xpForLevel(maxGate, config.curve);
  if (neededXp > reachableXp) {
    errors.push(
      `progression: top gate L${maxGate} needs ${neededXp} XP but the reference player earns ${reachableXp} in ${config.targetCompletionWeeks} weeks — the ladder must fit the season (§7.1)`
    );
  }
  // THE 100-ladder invariant: under per-season divisor tuning, "the cap lands
  // near the end" is the core promise of every season config.
  if (config.curve.maxLevel !== null) {
    const capXp = xpForLevel(config.curve.maxLevel, config.curve);
    if (capXp > reachableXp) {
      errors.push(
        `progression: cap L${config.curve.maxLevel} needs ${capXp} XP but the reference player earns ${reachableXp} in ${config.targetCompletionWeeks} weeks — lower the divisor (${config.curve.divisor}) or the cap`
      );
    }
  }
  return errors;
}

/**
 * Everything: structure AND pacing. Use wherever a progression config is
 * WRITTEN — the season pinner, the seed, the admin console.
 */
export function validateProgressionConfigForWrite(config: ProgressionConfig): string[] {
  return [...validateProgressionConfig(config), ...validateProgressionPacing(config)];
}

/**
 * The divisor that puts `maxLevel` at the END of a season of the given shape.
 * THE per-season tuning entry point: pick the season's length and expected
 * play-rate, and this returns the curve that makes the shipped gate ladder
 * land at the same fractions of that season as every other season.
 *
 * Rounded DOWN so the cap lands at-or-before the finish line rather than just
 * past it (a cap nobody reaches fails validateProgressionConfig).
 *
 * Fractional by design, to 3 decimal places. An integer divisor lands the cap
 * noticeably early on short seasons — and on a season shorter than about two
 * reference-days it cannot fit a 100-ladder at all (`floor()` bottoms out at 1
 * and the cap becomes unreachable), which would make the season un-creatable.
 * Three decimals puts the cap within a rounding error of the finish line at
 * every season length.
 */
export function divisorForSeason(referenceXpPerDay: number, targetCompletionWeeks: number, maxLevel: number): number {
  if (maxLevel <= 1) return 1;
  const reachableXp = Math.max(0, referenceXpPerDay * targetCompletionWeeks * 7);
  const exact = reachableXp / (maxLevel - 1) ** 2;
  // Truncate, never round: rounding UP would push the cap past the finish line
  // and fail the reachability check it exists to satisfy.
  const truncated = Math.floor(exact * 1000) / 1000;
  return truncated > 0 ? truncated : 0.001;
}

export interface GatePacing {
  contentKind: string;
  contentKey: string;
  minLevel: number;
  xpRequired: number;
  /** Share of the season's reference XP this gate consumes (0–1+). */
  seasonFraction: number;
  /** Days into the season a reference player clears it. */
  daysIn: number;
}

export interface ProgressionPacing {
  seasonDays: number;
  reachableXp: number;
  capXp: number;
  /** Where the level cap lands. ~1 is ideal; <1 leaves a dead zone at the end. */
  capSeasonFraction: number;
  gates: GatePacing[];
}

/**
 * Non-throwing pacing report — what a config actually DOES to a season.
 * Feeds the console's tuning view and the per-season sanity check. Kept out of
 * `validateProgressionConfig` on purpose: a season that caps early is worth
 * looking at, but it is not a reason to refuse to serve the game.
 */
export function progressionPacing(config: ProgressionConfig): ProgressionPacing {
  const seasonDays = config.targetCompletionWeeks * 7;
  const reachableXp = config.referenceXpPerDay * seasonDays;
  const capXp = config.curve.maxLevel === null ? Number.POSITIVE_INFINITY : xpForLevel(config.curve.maxLevel, config.curve);
  const perDay = config.referenceXpPerDay > 0 ? config.referenceXpPerDay : 1;
  return {
    seasonDays,
    reachableXp,
    capXp,
    capSeasonFraction: reachableXp > 0 ? capXp / reachableXp : Number.POSITIVE_INFINITY,
    gates: config.gates
      .map((g) => {
        const xpRequired = xpForLevel(g.minLevel, config.curve);
        return {
          contentKind: g.contentKind,
          contentKey: g.contentKey,
          minLevel: g.minLevel,
          xpRequired,
          seasonFraction: reachableXp > 0 ? xpRequired / reachableXp : Number.POSITIVE_INFINITY,
          daysIn: xpRequired / perDay,
        };
      })
      .sort((a, b) => a.minLevel - b.minLevel),
  };
}

/**
 * §3 — THE one XP award path: base × source weight × season multiplier ×
 * the player's XP booster (`boosterMultiplier(player.boosters, "xp", now)`
 * from boosters.ts — 1 when none is live). Floored once, at the end.
 */
export function awardXp(
  base: number,
  source: XpSource,
  config: ProgressionConfig,
  seasonMultiplier = 1,
  boostMultiplier = 1
): number {
  return Math.floor(Math.max(0, base) * (config.weights[source] ?? 1) * seasonMultiplier * boostMultiplier);
}

/** Gate lookup: absent = level 1 (§4 fail-open; the completeness validator guards the shipped table). */
export function gateFor(config: ProgressionConfig, contentKind: string, contentKey: string): number {
  return config.gates.find((g) => g.contentKind === contentKind && g.contentKey === contentKey)?.minLevel ?? 1;
}

/** Write-path gate check (spec §4: server-side, XP is the truth). */
export function clearsGate(xp: number, config: ProgressionConfig, contentKind: string, contentKey: string): boolean {
  return meetsLevelGate(xp, gateFor(config, contentKind, contentKey), config.curve);
}

/**
 * Turn-cost table (progression spec §5) — ONE copy of the per-action costs
 * v1 scattered across ~15 functions. Module-specific costs that are already
 * catalog data (capture attack, planet claim/structure) stay in their
 * catalogs; distance-based costs (warp, tesseract 25) stay formulas.
 */
export const TURN_COSTS = {
  move: 1,
  wormhole: 1,
  trade: 1,
  combat: 1,
  ordnanceDeploy: 1,
  ordnanceAttack: 1,
  /** #371: scoop your own mines back into inventory. */
  ordnanceRecover: 1,
  /** #371: a Patrol-line T3+ hull sweeping hostile mines (torpedoes are the per-mine cost). */
  ordnanceSweep: 1,
  smuggleBuy: 1,
  smuggleSell: 1,
  /** Trader NPC roadside deal — one transaction (mercenaries/traders spec §4.1). */
  npcTrade: 1,
  /** Trader NPC shakedown, yield or resist (spec §5.1). */
  npcRob: 1,
  /** Retinue hiring is a port service — credits are the cost, not turns (§2.1). */
  mercHire: 0,
  fleetStrike: 1,
  captureFollowup: 1, // capture/raze after the siege (attack cost is capture_config)
  /** Planetary minelaying (planet-sector-defense spec §7.6.7 — THE authority
   *  for the cost; planet_config deliberately carries no turn knob). */
  planetLayMines: 1,
  /** #376: load planet-made fighters/torps onto a landed ship. */
  planetLoadArmory: 1,
  /** Tesseract flat jump cost (spec §5: 25; the warp FORMULA stays in nav.ts). */
  tesseract: 25,
  /** Active scan costs radius × this (v1: cost = radius, i.e. 1 per ring). */
  scanPerRadius: 1,
  /** Landmark interaction. Shipped free (spec §5 tables "ruins 2" — v1 never charged; the knob exists, seasons decide). */
  landmarkInteract: 0,
  /** Port repair. Shipped free (v1 repairV1: no turn cost; spec §5 tables "repair 2" — the knob exists, seasons decide). */
  repair: 0,
  /**
   * Destroying ANOTHER captain's nav beacon (v1 navRemoveBeaconV1: 1 turn).
   * Recalling your own stays free — this cost only ever applies to the
   * foreign-destroy path.
   */
  beaconDestroy: 1,
  /**
   * Jettisoning Mining Workers (factions §2 deed, −10 alignment each). v1
   * jettisonWorkersV1 charged no turns — shipped free for parity; the knob
   * exists, seasons decide.
   */
  jettisonWorkers: 0,
} as const;

export type TurnCostAction = keyof typeof TURN_COSTS;

/**
 * Leg 4 (§5/§6): the table becomes CONFIG (`turn_costs` key) with the
 * season cycle knobs alongside. Costs may be 0 (banking-style free actions)
 * but never negative. Turns never carry ACROSS SEASONS (doctrine); within a
 * season, `regenMode: "accrue"` banks them (#337 — 500 per 12h, cap 1,000).
 */
export const TURN_REGEN_MODES = ["reset", "accrue"] as const;
export type TurnRegenMode = (typeof TURN_REGEN_MODES)[number];
/** Ceiling on any turn tank — players.turns/max_turns are smallint. */
export const MAX_TURN_TANK = 32_767;

export interface TurnCostsConfig {
  costs: Record<TurnCostAction, number>;
  /**
   * TURN-cycle length: governs lazy regen boundaries, next-reset display,
   * and the provisions ration window. World-tick mechanics (planet
   * production, cloak expiry, capture windows) stay on the 4h infra
   * boundary — the worker cron is fixed, not config.
   */
  cycleLengthHours: number;
  /**
   * Turn tank cap = players.maxTurns. Seeds the column at join. In "reset"
   * mode existing rows keep theirs (legacy); a write that enters, leaves or
   * reshapes "accrue" mode moves every live captain's cap with it (the
   * one-shot regime switch in @bbs/jobs setGameConfig — #337).
   */
  maxTurns: number;
  /**
   * How the tank regenerates at each cycle boundary (#337):
   *   - "reset": refill to the cap, unused turns discarded (v1 / design A7).
   *   - "accrue": add `turnsPerCycle`, capped at `maxTurns` (banked turns).
   * Defaults to "reset" so a deploy changes nothing until a galaxy's config
   * is written.
   */
  regenMode: TurnRegenMode;
  /** Turns granted per boundary in "accrue" mode (ignored in "reset"). */
  turnsPerCycle: number;
  /** Agri-port provision BASE price: what the first turn of a cycle costs (cr). */
  provisionRate: number;
  /** Provision ration per TURN cycle (turns, not purchases) — buyProvisions reads this. */
  provisionMaxPerCycle: number;
  /**
   * Escalation per turn bought within one cycle (#369): the n-th provision
   * of a cycle (0-based) costs round(provisionRate × growth^n). 1 = the
   * legacy flat price. With banked turns provisions are the ONLY way past
   * the daily bound, so they are priced as a luxury that climbs.
   */
  provisionPriceGrowth: number;
}

export const DEFAULT_TURN_COSTS_CONFIG: TurnCostsConfig = {
  costs: { ...TURN_COSTS },
  cycleLengthHours: 4,
  maxTurns: 250,
  regenMode: "reset",
  turnsPerCycle: 250,
  provisionRate: 800,
  // #369: a scaling sink — 800 × 1.5ⁿ per turn within a cycle, 20 per cycle
  // (the 20th turn of a cycle costs ~1.77M; all 20 ≈ 5.3M).
  provisionMaxPerCycle: 20,
  provisionPriceGrowth: 1.5,
};

/** Hard ceiling on any single provision's price — keeps a typo'd knob from minting absurd quotes. */
export const MAX_PROVISION_UNIT_PRICE = 1_000_000_000;

/** Price of the provision bought after `alreadyBought` this cycle (0-based n) — THE provision price path. */
export function provisionUnitPrice(
  config: Pick<TurnCostsConfig, "provisionRate" | "provisionPriceGrowth">,
  alreadyBought: number
): number {
  return Math.min(MAX_PROVISION_UNIT_PRICE, Math.round(config.provisionRate * config.provisionPriceGrowth ** alreadyBought));
}

/** Total for `count` more provisions after `alreadyBought` this cycle (each turn priced on its own rung). */
export function provisionQuote(
  config: Pick<TurnCostsConfig, "provisionRate" | "provisionPriceGrowth">,
  alreadyBought: number,
  count: number
): number {
  let total = 0;
  for (let i = 0; i < count; i++) total += provisionUnitPrice(config, alreadyBought + i);
  return total;
}

export function validateTurnCostsConfig(config: TurnCostsConfig): string[] {
  const errors: string[] = [];
  for (const action of Object.keys(TURN_COSTS) as TurnCostAction[]) {
    const cost = config.costs?.[action];
    if (typeof cost !== "number" || !Number.isInteger(cost) || cost < 0) {
      errors.push(`turn_costs: ${action} must be a non-negative integer (got ${cost})`);
    }
  }
  // Unknown keys fail closed — a typo'd override should not silently no-op.
  for (const key of Object.keys(config.costs ?? {})) {
    if (!(key in TURN_COSTS)) errors.push(`turn_costs: unknown action "${key}" (not in the catalog)`);
  }
  // Must DIVIDE 24: the cycle grid is anchored at UTC midnight
  // (getCycleBoundary), so a 5h/7h/… cycle would leave a short last block
  // that jumps across midnight and misplaces the next boundary.
  if (
    !Number.isInteger(config.cycleLengthHours) ||
    config.cycleLengthHours < 1 ||
    config.cycleLengthHours > 24 ||
    24 % config.cycleLengthHours !== 0
  ) {
    errors.push(`turn_costs: cycleLengthHours must divide 24 (1, 2, 3, 4, 6, 8, 12, 24; got ${config.cycleLengthHours})`);
  }
  // players.max_turns / players.turns are smallint columns.
  if (!Number.isInteger(config.maxTurns) || config.maxTurns < 1 || config.maxTurns > MAX_TURN_TANK) {
    errors.push(`turn_costs: maxTurns must be an integer 1..${MAX_TURN_TANK} (got ${config.maxTurns})`);
  }
  if (!TURN_REGEN_MODES.includes(config.regenMode)) {
    errors.push(`turn_costs: regenMode must be one of ${TURN_REGEN_MODES.join(", ")} (got ${String(config.regenMode)})`);
  }
  if (!Number.isInteger(config.turnsPerCycle) || config.turnsPerCycle < 1) {
    errors.push(`turn_costs: turnsPerCycle must be a positive integer (got ${config.turnsPerCycle})`);
  } else if (config.regenMode === "accrue" && config.turnsPerCycle > config.maxTurns) {
    // A grant bigger than the bank is just a reset with extra steps — and a
    // typo'd one (5000 for 500) would silently hand every captain a full bank.
    errors.push(`turn_costs: turnsPerCycle (${config.turnsPerCycle}) must not exceed maxTurns (${config.maxTurns}) in accrue mode`);
  }
  if (typeof config.provisionRate !== "number" || config.provisionRate < 0) {
    errors.push(`turn_costs: provisionRate must be non-negative (got ${config.provisionRate})`);
  }
  if (!Number.isInteger(config.provisionMaxPerCycle) || config.provisionMaxPerCycle < 0) {
    errors.push(`turn_costs: provisionMaxPerCycle must be a non-negative integer (got ${config.provisionMaxPerCycle})`);
  }
  // Optional on stored rows (merge-on-load fills the default). Below 1 the
  // luxury would get cheaper the more you buy.
  if (typeof config.provisionPriceGrowth !== "number" || !(config.provisionPriceGrowth >= 1) || config.provisionPriceGrowth > 10) {
    errors.push(`turn_costs: provisionPriceGrowth must be between 1 and 10 (got ${config.provisionPriceGrowth})`);
  }
  return errors;
}
