/**
 * Corp alignment — the banner as a MEMBERSHIP CONTRACT and a TERRITORIAL
 * CLAIM, never a stat (corp-alignment-mechanics spec v0.1, APPROVED
 * 2026-08-04).
 *
 * Doctrine (spec §1.2 / §5.4): personal alignment keeps its monopoly on
 * price bands, docking gates, the combat bonus and arrest. There is no corp
 * alignment SCORE, no averaging, no corp benefit curve, no second ladder.
 * The banner buys exactly two things — who may fly it (§3) and what
 * territory it may hold (§5.1) — plus one deliberately small numeric perk
 * (`committedHoldBonus`, §5.2) and one till term for hostiles (§5.3).
 *
 * Thresholds are BORROWED, not invented: the hostility ceiling resolves to
 * the factions spec's `dockingHostileThreshold` (±300 — the same number as
 * capital docking and PvP classification) unless a season deliberately
 * diverges it, and "side" is always `playerAlignmentFaction`.
 *
 * Everything here is pure: dates and config in, decisions out.
 */
import { alignmentPricedFactionOf, type FactionConfig, type FactionSide } from "./factions.js";
import { DEFAULT_CYCLE_INTERVAL_HOURS } from "./turns.js";

/**
 * THE one definition of the three banner values. `packages/contracts`
 * re-exports this array as `CORP_ALIGNMENTS` (its historical home) and the
 * DB CHECK derives from it — @bbs/db and @bbs/contracts both depend on
 * @bbs/domain, so this is the only layer all three can share (spec §11.12).
 */
export const CORP_ALIGNMENTS = ["federation", "independent", "pirate"] as const;
export type CorpAlignment = (typeof CORP_ALIGNMENTS)[number];

export function isCorpAlignment(value: unknown): value is CorpAlignment {
  return typeof value === "string" && (CORP_ALIGNMENTS as readonly string[]).includes(value);
}

/** Narrow an unvalidated column read to the enum; anything else reads as `independent`. */
export function toCorpAlignment(value: unknown): CorpAlignment {
  return isCorpAlignment(value) ? value : "independent";
}

// ---------------------------------------------------------------------------
// §8 config — game_config key `corp_alignment` (the first corps config key).
// ---------------------------------------------------------------------------

export interface CorpAlignmentConfig {
  /** Master switch (§9 step 2). `false` ⇒ the column is display-only again. */
  enabled: boolean;
  /**
   * Hostility ceiling for banner membership (§3.1). OPTIONAL on purpose:
   * unset resolves to `factions.dockingHostileThreshold`, so this spec adds
   * no second threshold constant. Setting it IS the deliberate divergence.
   */
  joinTolerance?: number;
  /** 4h ticks out of tolerance before discharge (12 = 48h). */
  driftGraceTicks: number;
  /** §3.3.4 — a drifted LEADER flips the banner instead of being discharged. */
  leaderDriftFlipsBanner: boolean;
  /** Credits burned from the CORP BANK per flip (never a member's wallet). */
  flipFee: number;
  /** Minimum hours between flips. */
  flipCooldownHours: number;
  /** §9 grandfather: never-flipped `independent` corps flip once free. */
  firstFlipFree: boolean;
  /** §5.2 — extra held-port slots for a committed banner. THE only numeric perk. */
  committedHoldBonus: number;
  /** §5.3 — occupation levy for opposite-side non-members. */
  hostileLevyPp: number;
  /** §5.1 port-holding gate. */
  territoryEnforced: boolean;
}

/**
 * Ships DARK (§9 step 2): `enabled: false` so the first deploy changes
 * nothing for live players. The console flips it at a season boundary, and
 * rollback is flipping it back.
 */
export const DEFAULT_CORP_ALIGNMENT_CONFIG: CorpAlignmentConfig = {
  enabled: false,
  // joinTolerance intentionally unset — resolves to dockingHostileThreshold (300).
  driftGraceTicks: 12,
  leaderDriftFlipsBanner: true,
  flipFee: 250_000,
  flipCooldownHours: 168,
  firstFlipFree: true,
  committedHoldBonus: 1,
  hostileLevyPp: 0.02,
  territoryEnforced: true,
};

/**
 * §8 validators — fail-to-load on breach. `occupationLevyPp` is the capture
 * config's standard levy: a "hostile" levy that undercuts it is a config bug.
 */
export function validateCorpAlignmentConfig(
  config: CorpAlignmentConfig,
  occupationLevyPp = 0.01
): string[] {
  const errors: string[] = [];
  if (typeof config.enabled !== "boolean") errors.push("corp_alignment: enabled must be a boolean");
  if (config.joinTolerance !== undefined) {
    if (!Number.isFinite(config.joinTolerance) || config.joinTolerance < 0 || config.joinTolerance > 1000) {
      errors.push("corp_alignment: joinTolerance must be in [0, 1000]");
    }
  }
  if (!Number.isInteger(config.driftGraceTicks) || config.driftGraceTicks < 1) {
    errors.push("corp_alignment: driftGraceTicks must be a positive integer");
  }
  if (!Number.isFinite(config.flipFee) || config.flipFee < 0) errors.push("corp_alignment: flipFee must be >= 0");
  if (!Number.isFinite(config.flipCooldownHours) || config.flipCooldownHours < 0) {
    errors.push("corp_alignment: flipCooldownHours must be >= 0");
  }
  if (!Number.isInteger(config.committedHoldBonus) || config.committedHoldBonus < 0 || config.committedHoldBonus > 3) {
    errors.push("corp_alignment: committedHoldBonus must be an integer in [0, 3]");
  }
  if (!Number.isFinite(config.hostileLevyPp) || config.hostileLevyPp < 0 || config.hostileLevyPp > 0.1) {
    errors.push("corp_alignment: hostileLevyPp must be in [0, 0.1]");
  } else if (config.hostileLevyPp < occupationLevyPp) {
    errors.push("corp_alignment: hostileLevyPp must be >= capture.occupationLevyPp — a hostile levy never undercuts the standard one");
  }
  return errors;
}

/**
 * The resolved hostility ceiling (§3.1). Defaults to the factions spec's
 * capital-docking threshold — ONE number, three uses — so an unset knob can
 * never drift away from the rest of the ±300 bucket.
 */
export function corpJoinTolerance(
  config: CorpAlignmentConfig,
  factions: Pick<FactionConfig, "dockingHostileThreshold">
): number {
  return config.joinTolerance ?? factions.dockingHostileThreshold;
}

/** Grace window in ms — `driftGraceTicks` × the 4h world cycle. */
export function driftGraceMs(config: CorpAlignmentConfig, cycleHours = DEFAULT_CYCLE_INTERVAL_HOURS): number {
  return config.driftGraceTicks * cycleHours * 60 * 60 * 1000;
}

// ---------------------------------------------------------------------------
// §3 membership — the hostility ceiling.
// ---------------------------------------------------------------------------

/**
 * §3.1: a Federation corp will not knowingly harbor a wanted pirate; a
 * pirate crew will not sail with a badge. Deliberately NOT membership-grade
 * (±500) — you don't have to be a hero to fly a Federation flag, you just
 * can't be a villain. Boundary values themselves pass (§11.4).
 */
export function bannerAllowsMember(banner: CorpAlignment, alignment: number, tolerance: number): boolean {
  if (banner === "independent") return true;
  if (banner === "federation") return alignment >= -tolerance;
  return alignment <= tolerance;
}

/** The refusal copy shown at every enforcement point (§3.2). */
export function bannerRefusalMessage(banner: CorpAlignment): string {
  if (banner === "pirate") {
    return "This crew flies the Pirate banner; your lawful record won't pass their vetting.";
  }
  return "This corporation flies the Federation banner; your record won't pass their vetting.";
}

// ---------------------------------------------------------------------------
// §5.1 territory — the port-holding rule (the real teeth).
// ---------------------------------------------------------------------------

/**
 * A committed banner may hold anything EXCEPT the opposing faction's
 * archetypes. Written against `alignmentPricedFactionOf` (the one archetype
 * →faction map) so it stays correct the day a season un-protects something.
 * Attacking and razing are never banner-gated — only HOLDING carries the flag.
 */
export function bannerAllowsPort(banner: CorpAlignment, archetype: string): boolean {
  if (banner === "independent") return true;
  const side = alignmentPricedFactionOf(archetype);
  return side === "neutral" || side === banner;
}

/** The archetypes in `held` that the target banner may not hold (§4.2 HOLD_CONFLICT). */
export function conflictingHolds(banner: CorpAlignment, heldArchetypes: readonly string[]): string[] {
  return [...new Set(heldArchetypes.filter((a) => !bannerAllowsPort(banner, a)))];
}

// ---------------------------------------------------------------------------
// §5.3 occupation levy — the banner at the till.
// ---------------------------------------------------------------------------

/**
 * The levy a NON-MEMBER pays at a held port, in percentage points:
 * same-side ⇒ waived (0), opposite-side ⇒ `hostileLevyPp`, neutral or an
 * `independent` holder ⇒ today's `occupationLevyPp`. It only ever RAISES
 * what a hostile pays, so the market spec's round-trip-loses invariant is
 * untouched.
 */
export function heldPortLevyPp(
  config: CorpAlignmentConfig,
  occupationLevyPp: number,
  traderSide: FactionSide,
  banner: CorpAlignment
): number {
  if (!config.enabled) return occupationLevyPp;
  if (banner === "independent" || traderSide === "neutral") return occupationLevyPp;
  return traderSide === banner ? 0 : config.hostileLevyPp;
}

// ---------------------------------------------------------------------------
// §4 the flip — leader-set, fee, cooldown.
// ---------------------------------------------------------------------------

export type BannerFlipBlock = "DISABLED" | "SAME_BANNER" | "FLIP_COOLDOWN" | "INSUFFICIENT_BANK" | "HOLD_CONFLICT";

export interface BannerFlipQuote {
  /** Credits the corp bank pays (0 on the grandfathered first flip). */
  fee: number;
  /** §9 grandfather: never-flipped `independent` corp ⇒ free and cooldown-exempt. */
  free: boolean;
  /** When the next flip becomes legal (null = no cooldown running). */
  cooldownUntil: Date | null;
  /** Archetypes the target banner may not hold — release them first. */
  conflicts: string[];
  blockedBy: BannerFlipBlock | null;
}

export function bannerFlipQuote(
  config: CorpAlignmentConfig,
  corp: {
    alignment: CorpAlignment;
    alignmentChangedAt: Date | null;
    bankCredits: number;
    heldArchetypes: readonly string[];
  },
  target: CorpAlignment,
  now: Date
): BannerFlipQuote {
  const free = config.firstFlipFree && corp.alignment === "independent" && corp.alignmentChangedAt === null;
  const fee = free ? 0 : config.flipFee;
  const cooldownUntil = corp.alignmentChangedAt
    ? new Date(corp.alignmentChangedAt.getTime() + config.flipCooldownHours * 60 * 60 * 1000)
    : null;
  const conflicts = config.territoryEnforced ? conflictingHolds(target, corp.heldArchetypes) : [];

  let blockedBy: BannerFlipBlock | null = null;
  if (!config.enabled) blockedBy = "DISABLED";
  else if (corp.alignment === target) blockedBy = "SAME_BANNER";
  else if (!free && cooldownUntil && cooldownUntil > now) blockedBy = "FLIP_COOLDOWN";
  else if (corp.bankCredits < fee) blockedBy = "INSUFFICIENT_BANK";
  else if (conflicts.length > 0) blockedBy = "HOLD_CONFLICT";

  return { fee, free, cooldownUntil, conflicts, blockedBy };
}

// ---------------------------------------------------------------------------
// §3.3 drift — grace, then discharge.
// ---------------------------------------------------------------------------

/**
 * `none`   — nothing to do (in tolerance and unstamped, or still in grace)
 * `stamp`  — first tick out of tolerance: stamp + warn
 * `clear`  — came back inside the ceiling: clear the stamp + reassure
 * `discharge`   — grace expired: remove exactly as leaveCorp removes
 * `flip_banner` — grace expired on the LEADER: the corp goes independent
 */
export type DriftAction = "none" | "stamp" | "clear" | "discharge" | "flip_banner";

export function driftActionFor(
  config: CorpAlignmentConfig,
  member: { alignment: number; isLeader: boolean; outOfBannerSince: Date | null },
  banner: CorpAlignment,
  tolerance: number,
  now: Date,
  cycleHours = DEFAULT_CYCLE_INTERVAL_HOURS
): DriftAction {
  if (!config.enabled) return "none";
  if (bannerAllowsMember(banner, member.alignment, tolerance)) {
    return member.outOfBannerSince ? "clear" : "none";
  }
  if (!member.outOfBannerSince) return "stamp";
  if (now.getTime() - member.outOfBannerSince.getTime() < driftGraceMs(config, cycleHours)) return "none";
  // The leader is NEVER auto-discharged — dissolving a corp because its
  // founder went pirate destroys the bank and the ports for everyone else.
  if (member.isLeader) return config.leaderDriftFlipsBanner ? "flip_banner" : "none";
  return "discharge";
}

export interface BannerStatus {
  /** False ⇒ the grace clock is running (or about to start next tick). */
  inTolerance: boolean;
  outOfBannerSince: Date | null;
  /** When the grace expires — discharge for a member, banner flip for the leader. */
  dischargeAt: Date | null;
}

/** The client-facing read of §3.3 for one member (spec §12 `corpViewOutput.bannerStatus`). */
export function bannerStatusFor(
  config: CorpAlignmentConfig,
  member: { alignment: number; outOfBannerSince: Date | null },
  banner: CorpAlignment,
  tolerance: number,
  cycleHours = DEFAULT_CYCLE_INTERVAL_HOURS
): BannerStatus {
  if (!config.enabled) return { inTolerance: true, outOfBannerSince: null, dischargeAt: null };
  const inTolerance = bannerAllowsMember(banner, member.alignment, tolerance);
  const since = member.outOfBannerSince;
  return {
    inTolerance,
    outOfBannerSince: since,
    dischargeAt: !inTolerance && since ? new Date(since.getTime() + driftGraceMs(config, cycleHours)) : null,
  };
}
