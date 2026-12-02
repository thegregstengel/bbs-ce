/**
 * Bounty rules — conflict spec §7 (v1 bountyV1 formulas). All values config.
 */

export interface BountyConfig {
  postMin: number;
  postMax: number;
  postFeePct: number;
  postExpiryDays: number;
  /** Faction auto-bounty: min(base × tierMult × sqrt(factionKills), cap). */
  autoBase: number;
  autoTierMultipliers: number[]; // T1..T5
  autoCap: number;
  /**
   * Heat decay: a faction's heat halves every this many hours with no new
   * offence against that faction: round(heatThen * 0.5^(elapsed / halfLife)).
   * The warrant shrinks with it via the √ formula; at zero it lapses. 0 means
   * heat never cools. Optional on a stored row; merge-on-load supplies the default.
   */
  heatHalfLifeHours: number;
  /** That faction's NPCs shoot on sight only while your heat is ABOVE this (and a warrant is live). */
  shootOnSightHeat: number;
}

export const DEFAULT_BOUNTY_CONFIG: BountyConfig = {
  postMin: 500,
  postMax: 100_000,
  postFeePct: 0.1,
  postExpiryDays: 7,
  autoBase: 500,
  autoTierMultipliers: [1, 2, 4, 8, 16],
  autoCap: 500_000,
  heatHalfLifeHours: 72,
  shootOnSightHeat: 2,
};

/** Stored rows predate the #415 knobs: fill what's absent from the defaults (the loader's merge). */
export function mergeStoredBountyConfig(stored: Partial<BountyConfig>): BountyConfig {
  return { ...DEFAULT_BOUNTY_CONFIG, ...stored };
}

export function validateBountyConfig(c: BountyConfig): string[] {
  const errors: string[] = [];
  if (c.postMin <= 0 || c.postMax < c.postMin) errors.push("bounty: bad post bounds");
  if (c.autoTierMultipliers.length !== 5) errors.push("bounty: autoTierMultipliers must have 5 entries");
  if (!(Number.isFinite(c.heatHalfLifeHours) && c.heatHalfLifeHours >= 0)) {
    errors.push("bounty: heatHalfLifeHours must be >= 0 (0 = no decay)");
  }
  if (!(Number.isInteger(c.shootOnSightHeat) && c.shootOnSightHeat >= 0)) errors.push("bounty: shootOnSightHeat must be an integer >= 0");
  return errors;
}

/** v1 generateFactionBounty: heat scales with the square root of your kill count. */
export function factionBountyAmount(config: BountyConfig, tier: number, factionKills: number): number {
  const mult = config.autoTierMultipliers[Math.min(Math.max(tier, 1), 5) - 1]!;
  return Math.min(Math.floor(config.autoBase * mult * Math.sqrt(Math.max(1, factionKills))), config.autoCap);
}

/** The two faction bounty sources and the `players.stats` counters that stack them. */
export type FactionBountySource = "federation" | "pirate_syndicate";

/**
 * §7's `factionKills`, GENERALIZED (mercenaries & trader-interactions spec
 * §5.3): the Federation's board counts patrol kills AND lane robberies, so a
 * pirate who never fires on a patrol still becomes WANTED. One copy — every
 * heat write and every √-stacking read goes through this.
 */
export const FACTION_HEAT_COUNTERS: Record<FactionBountySource, readonly string[]> = {
  federation: ["federationKills", "traderRobberies"],
  pirate_syndicate: ["pirateKills"],
};

/**
 * Settled heat (#411): when a faction warrant is paid off — voluntarily at
 * the registry or seized by an arrest at dock — the offence count at that
 * moment is recorded here, and heat counts only offences PAST it. The raw
 * counters stay untouched: season awards and lifetime stats read them.
 */
export const FACTION_HEAT_PAID_KEY: Record<FactionBountySource, string> = {
  federation: "federationHeatPaid",
  pirate_syndicate: "pirateHeatPaid",
};

/** Offences the faction still holds against you (raw counters minus what's been settled). */
export function factionHeatCount(stats: Record<string, number>, source: FactionBountySource): number {
  const raw = FACTION_HEAT_COUNTERS[source].reduce((sum, key) => sum + (stats[key] ?? 0), 0);
  return Math.max(0, raw - (stats[FACTION_HEAT_PAID_KEY[source]] ?? 0));
}

/** The stats patch that settles a faction's heat: the next offence counts as the first. */
export function settledHeatPatch(stats: Record<string, number>, source: FactionBountySource): Record<string, number> {
  const raw = FACTION_HEAT_COUNTERS[source].reduce((sum, key) => sum + (stats[key] ?? 0), 0);
  return { [FACTION_HEAT_PAID_KEY[source]]: raw };
}

/**
 * Last-offence time per faction (#415), epoch ms in `players.stats` beside the
 * settled baseline. Decay is measured from this moment.
 */
export const FACTION_HEAT_AT_KEY: Record<FactionBountySource, string> = {
  federation: "federationHeatAt",
  pirate_syndicate: "pirateHeatAt",
};

/** The decay clock: half-life in ms + last-offence time, or null when heat can't decay. */
function decayClock(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource
): { halfLifeMs: number; at: number } | null {
  const at = stats[FACTION_HEAT_AT_KEY[source]];
  if (!(config.heatHalfLifeHours > 0) || typeof at !== "number" || !Number.isFinite(at)) return null;
  return { halfLifeMs: config.heatHalfLifeHours * 3_600_000, at };
}

function heatAt(then: number, clock: { halfLifeMs: number; at: number }, t: number): number {
  const elapsed = Math.max(0, t - clock.at);
  // ROUNDED, not floored: a floor drops heat by one the instant after any
  // offence (3 → 2.99 → 2), so a first-offence warrant would lapse at once.
  // Rounding gives every offence a full half-life: heat 1 lasts 72h.
  return Math.round(then * Math.pow(0.5, elapsed / clock.halfLifeMs));
}

/**
 * Heat as of `now` (#415): the settled count at the last offence, halved per
 * half-life since — round(heatThen × 0.5^(elapsed / halfLife)). Pure over
 * (raw counters, settled baseline, last-offence time, now): nothing is
 * written as time passes; an offence folds the decay so far into the
 * baseline (`offenceHeatPatch`).
 */
export function decayedFactionHeat(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource,
  now: number
): number {
  const then = factionHeatCount(stats, source);
  const clock = decayClock(config, stats, source);
  return clock ? heatAt(then, clock, now) : then;
}

/**
 * The first moment (epoch ms) heat has cooled to `target` or below, or null
 * when it never will (no decay) — `now` or earlier if it already has.
 * round(H × 0.5^(t/h)) ≤ k  ⇔  H × 0.5^(t/h) < k + 0.5  ⇔  t > h × log2(H / (k + 0.5)).
 */
export function heatCoolsToAt(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource,
  target: number
): number | null {
  const then = factionHeatCount(stats, source);
  if (then <= target) return stats[FACTION_HEAT_AT_KEY[source]] ?? 0;
  const clock = decayClock(config, stats, source);
  if (!clock) return null;
  let t = clock.at + Math.floor(clock.halfLifeMs * Math.log2(then / (target + 0.5)));
  // Float guard: settle on the exact first millisecond.
  for (let i = 0; i < 4 && heatAt(then, clock, t) > target; i++) t += 1;
  for (let i = 0; i < 4 && t > clock.at && heatAt(then, clock, t - 1) <= target; i++) t -= 1;
  return t;
}

/** When heat next drops by at least one (epoch ms), or null if it is zero / never decays. */
export function nextHeatDecayAt(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource,
  now: number
): number | null {
  const heat = decayedFactionHeat(config, stats, source, now);
  if (heat === 0) return null;
  return heatCoolsToAt(config, stats, source, heat - 1);
}

/**
 * The stats patch an OFFENCE writes BEFORE bumping its raw counter: the decay
 * so far is folded into the settled baseline (so heat resumes from its cooled
 * value, not the old peak) and the decay clock restarts at `now`. Raw
 * counters stay untouched — season awards and lifetime stats read them.
 */
export function offenceHeatPatch(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource,
  now: number
): Record<string, number> {
  const raw = FACTION_HEAT_COUNTERS[source].reduce((sum, key) => sum + (stats[key] ?? 0), 0);
  return {
    [FACTION_HEAT_PAID_KEY[source]]: raw - decayedFactionHeat(config, stats, source, now),
    [FACTION_HEAT_AT_KEY[source]]: now,
  };
}

/**
 * A live faction warrant's amount as of `now` (#415). The bounty row keeps
 * the FACE amount written at the last offence (√ of the heat then); as heat
 * cools the warrant shrinks along the same √ curve — face × √(heatNow /
 * heatThen) — and reads 0 once heat is gone (the caller lapses the row).
 * Never persisted shrunk: recomputing from the face keeps it idempotent.
 */
export function factionWarrantAmount(
  config: BountyConfig,
  faceAmount: number,
  stats: Record<string, number>,
  source: FactionBountySource,
  now: number
): number {
  const then = factionHeatCount(stats, source);
  const heat = decayedFactionHeat(config, stats, source, now);
  if (heat >= then) return faceAmount; // no decay yet (or no timestamp)
  if (heat <= 0) return 0;
  return Math.max(1, Math.floor(faceAmount * Math.sqrt(heat / then)));
}

/** Shoot-on-sight (#415): a live warrant AND heat above the configured threshold. */
export function factionShootsOnSight(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource,
  now: number
): boolean {
  return decayedFactionHeat(config, stats, source, now) > config.shootOnSightHeat;
}

/**
 * The wanted-status outlook (#352): where your heat stands with a faction and
 * what your NEXT offence would set the warrant to. The warrant amount is the
 * §7 √-stacking formula over the offending NPC's tier, so the next step is
 * one amount per tier (T1..T5). Same `factionBountyAmount` the heat writes use.
 * Heat is the DECAYED heat as of `now` (#415).
 */
export interface FactionHeatOutlook {
  /** Offences the faction holds against you now (past the last settlement, after decay). */
  heat: number;
  /** Heat after one more offence. */
  nextHeat: number;
  /** Warrant the next offence sets, indexed by the offending NPC's tier (T1..T5). */
  nextAmountByTier: number[];
  /** The formula's knobs, for explaining it: min(base × tierMult × √heat, cap). */
  base: number;
  tierMultipliers: number[];
  cap: number;
  /** Heat halves every this many hours (0 = heat never cools). */
  halfLifeHours: number;
  /** When heat next drops by at least one (epoch ms), null if zero or no decay. */
  nextDecayAt: number | null;
  /**
   * When heat cools to the shoot-on-sight threshold (epoch ms) — the moment
   * the faction stops attacking on sight. Null unless heat is above it now
   * and decays.
   */
  shootOnSightEndsAt: number | null;
  /** Shoot-on-sight threshold: NPCs attack while heat is above this. */
  shootOnSightHeat: number;
}

export function factionHeatOutlook(
  config: BountyConfig,
  stats: Record<string, number>,
  source: FactionBountySource,
  now: number
): FactionHeatOutlook {
  const heat = decayedFactionHeat(config, stats, source, now);
  const nextHeat = heat + 1;
  return {
    heat,
    nextHeat,
    nextAmountByTier: config.autoTierMultipliers.map((_, i) => factionBountyAmount(config, i + 1, nextHeat)),
    base: config.autoBase,
    tierMultipliers: [...config.autoTierMultipliers],
    cap: config.autoCap,
    halfLifeHours: config.heatHalfLifeHours,
    nextDecayAt: nextHeatDecayAt(config, stats, source, now),
    shootOnSightEndsAt:
      heat > config.shootOnSightHeat ? heatCoolsToAt(config, stats, source, config.shootOnSightHeat) : null,
    shootOnSightHeat: config.shootOnSightHeat,
  };
}

export function postCost(config: BountyConfig, amount: number): number {
  return amount + Math.floor(amount * config.postFeePct);
}
