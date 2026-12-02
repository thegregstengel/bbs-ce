/**
 * Captain identity ladder — rank titles, milestone badges, Legend ranks.
 * (W1b: #346 alignment-track titles through L100, #347 a reward every five
 * levels, #348 Legend ranks past the cap.)
 *
 * ═══════════════════════ FAIRNESS CONTRACT ═══════════════════════
 * Everything here is PURELY COSMETIC (prestige doctrine, see prestige.ts).
 * No title, badge, or Legend rank may EVER feed a ship stat, credit
 * amount, turn count, combat roll, price, reputation — or a level gate.
 * The milestone ladder READS the progression gates to tell a captain what
 * is coming; it never writes, moves, or adds one (gates are frozen on a
 * running season, ruling 2026-08-15).
 *
 * One deliberate exception: Legend ranks open a handful of content tiers
 * that sit above everything the level ladder opens (T7 hulls, structure level
 * 8, top luxury items). That table and its gate check live in legend.ts (never
 * here) and read the rank through `paragonProgress` below. Titles and badges
 * ═════════════════════════════════════════════════════════════════
 *
 * Everything is DERIVED (level, xp, alignment in → display out), like the
 * lifetime titles in prestige.ts: nothing is stored, so an alignment swing
 * mid-season re-titles a captain on the very next read, and nothing needs a
 * migration or a backfill.
 */
import { DEFAULT_FACTION_CONFIG, type FactionConfig } from "./factions.js";
import { describeGate } from "./first-hour.js";
import { DEFAULT_PARAGON_XP_STEP, xpForLevel, type LevelGate, type ProgressionConfig } from "./progression.js";

// ---------------------------------------------------------------------------
// #346 — rank titles, three tracks by alignment band
// ---------------------------------------------------------------------------

export const RANK_TRACKS = ["lawful", "neutral", "outlaw"] as const;
export type RankTrack = (typeof RANK_TRACKS)[number];

export interface RankTitleRow {
  /** First level that wears this title (inclusive). */
  minLevel: number;
  lawful: string;
  neutral: string;
  outlaw: string;
}

/**
 * THE rank-title ladder — the one copy (the mobile client and the server
 * both read it; the old 9-step `LEVEL_RANKS` and the client's own mirror
 * are gone). A new title every 5 levels, L1 → L100, so every 5-level band
 * of the ladder carries at least one (#347).
 *
 * Lawful = the Federation service ladder; neutral = the free-trader guild
 * road; outlaw = a Trade Wars homage (the Nuisance/Menace classes) climbing
 * to the title the galaxy's #2 captain asked for by name.
 */
export const RANK_TITLES: readonly RankTitleRow[] = [
  { minLevel: 1, lawful: "Recruit", neutral: "Deckhand", outlaw: "Nuisance 3rd Class" },
  { minLevel: 5, lawful: "Private", neutral: "Peddler", outlaw: "Nuisance 2nd Class" },
  { minLevel: 10, lawful: "Corporal", neutral: "Hauler", outlaw: "Nuisance 1st Class" },
  { minLevel: 15, lawful: "Sergeant", neutral: "Freight Runner", outlaw: "Menace 3rd Class" },
  { minLevel: 20, lawful: "Warrant Officer", neutral: "Free Trader", outlaw: "Menace 2nd Class" },
  { minLevel: 25, lawful: "Ensign", neutral: "Licensed Trader", outlaw: "Menace 1st Class" },
  { minLevel: 30, lawful: "Lieutenant J.G.", neutral: "Merchant", outlaw: "Contraband Runner" },
  { minLevel: 35, lawful: "Lieutenant", neutral: "Merchant Captain", outlaw: "Smuggler" },
  { minLevel: 40, lawful: "Lieutenant Commander", neutral: "Shipmaster", outlaw: "Black Marketeer" },
  { minLevel: 45, lawful: "Commander", neutral: "Broker", outlaw: "Hijacker" },
  { minLevel: 50, lawful: "Captain", neutral: "Factor", outlaw: "Raider" },
  { minLevel: 55, lawful: "Commodore", neutral: "Master Trader", outlaw: "Corsair" },
  { minLevel: 60, lawful: "Rear Admiral", neutral: "Guild Merchant", outlaw: "Pirate" },
  { minLevel: 65, lawful: "Vice Admiral", neutral: "Merchant Venturer", outlaw: "Pirate Captain" },
  { minLevel: 70, lawful: "Admiral", neutral: "Trade Baron", outlaw: "Infamous Pirate" },
  { minLevel: 75, lawful: "Fleet Admiral", neutral: "Shipping Magnate", outlaw: "Dread Pirate" },
  { minLevel: 80, lawful: "Sector Marshal", neutral: "Merchant Lord", outlaw: "Reaver Lord" },
  { minLevel: 85, lawful: "Star Marshal", neutral: "Trade Sovereign", outlaw: "Enemy of the State" },
  { minLevel: 90, lawful: "Lord Protector", neutral: "Master of the Lanes", outlaw: "Terror of the Lanes" },
  { minLevel: 95, lawful: "Defender of the Federation", neutral: "Star Trader", outlaw: "Galactic Scourge" },
  { minLevel: 100, lawful: "Shield of the Federation", neutral: "Legend of the Spaceways", outlaw: "Evil Scourge" },
];

/**
 * Which title track an alignment flies. The ±`dockingHostileThreshold`
 * bucket (±300 shipped) — the same band the PvP classification and the
 * capital docking gates use — so a captain the Federation would turn away
 * at the dock never wears a Federation rank, and vice versa.
 */
export function rankTrackOf(
  alignment: number,
  factions: Pick<FactionConfig, "dockingHostileThreshold"> = DEFAULT_FACTION_CONFIG
): RankTrack {
  const band = factions.dockingHostileThreshold;
  if (alignment >= band) return "lawful";
  if (alignment <= -band) return "outlaw";
  return "neutral";
}

function titleRowFor(level: number): RankTitleRow {
  let row = RANK_TITLES[0]!;
  for (const candidate of RANK_TITLES) {
    if (level >= candidate.minLevel) row = candidate;
  }
  return row;
}

/** The rank title for a level on a track (levels past the ladder keep the top title). */
export function rankTitleFor(level: number, track: RankTrack): string {
  return titleRowFor(level)[track];
}

// ---------------------------------------------------------------------------
// #347 — milestone badges (derived, cosmetic) + the milestone ladder
// ---------------------------------------------------------------------------

export interface MilestoneBadge {
  key: string;
  label: string;
  icon: string;
  /** Level that earns it (season-scoped: it burns with the galaxy). */
  level: number;
}

/** A badge every 10 levels — the decade stripes. Derived from level, never stored. */
export const LEVEL_BADGES: readonly MilestoneBadge[] = [
  { key: "level_10", label: "Spaceworthy", icon: "🚀", level: 10 },
  { key: "level_20", label: "Lane Runner", icon: "🛰️", level: 20 },
  { key: "level_30", label: "Void-Hardened", icon: "🌌", level: 30 },
  { key: "level_40", label: "Sector Veteran", icon: "🎖️", level: 40 },
  { key: "level_50", label: "Half-Century", icon: "⭐", level: 50 },
  { key: "level_60", label: "Deep Spacer", icon: "🌠", level: 60 },
  { key: "level_70", label: "Star-Seasoned", icon: "✨", level: 70 },
  { key: "level_80", label: "Galaxy Elite", icon: "💫", level: 80 },
  { key: "level_90", label: "Living Legend", icon: "🏵️", level: 90 },
  { key: "level_100", label: "Centennial", icon: "👑", level: 100 },
];

/** Badges a level has earned, in ladder order. */
export function levelBadgesEarned(level: number): MilestoneBadge[] {
  return LEVEL_BADGES.filter((b) => level >= b.level);
}

/** Width of a milestone band: every band of this many levels carries a reward (#347). */
export const MILESTONE_BAND_LEVELS = 5;

export type MilestoneKind = "unlock" | "title" | "badge";

export interface MilestoneReward {
  level: number;
  kind: MilestoneKind;
  /** Gate `contentKind:contentKey` for unlocks, the badge key, or `title:<minLevel>`. */
  key: string;
  label: string;
}

/** Display label for a progression gate (the unlock half of the ladder). */
function unlockLabel(gate: LevelGate): string {
  switch (gate.contentKind) {
    case "ship_tier":
      return `Tier ${gate.contentKey} hulls`;
    case "structure":
      return `Planet ${gate.contentKey.replace(/_/g, " ")}`;
    case "upgrade":
      return gate.contentKey === "tesseract" ? "Tesseract drive" : `Upgrade: ${gate.contentKey.replace(/_/g, " ")}`;
    case "tech_module":
    case "mercenary":
      // Next-season gates (#385): the Captain's Log copy names them properly.
      return describeGate(gate).title;
    default:
      return gate.contentKey.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
}

/**
 * Every reward on the ladder for a track, ascending by level: the season's
 * live unlock gates (READ, never written), the title steps, the badges.
 * L1 is the starting title, not a reward, so the ladder begins above it.
 */
export function milestoneLadder(gates: readonly LevelGate[], track: RankTrack): MilestoneReward[] {
  const rewards: MilestoneReward[] = [
    ...gates
      .filter((g) => g.minLevel > 1)
      .map((g) => ({ level: g.minLevel, kind: "unlock" as const, key: `${g.contentKind}:${g.contentKey}`, label: unlockLabel(g) })),
    ...RANK_TITLES.filter((r) => r.minLevel > 1).map((r) => ({
      level: r.minLevel,
      kind: "title" as const,
      key: `title:${r.minLevel}`,
      label: r[track],
    })),
    ...LEVEL_BADGES.map((b) => ({ level: b.level, kind: "badge" as const, key: b.key, label: `${b.icon} ${b.label}` })),
  ];
  const order: Record<MilestoneKind, number> = { unlock: 0, title: 1, badge: 2 };
  return rewards.sort((a, b) => a.level - b.level || order[a.kind] - order[b.kind]);
}

/**
 * The 5-level bands (by first level: 1, 6, 11, …) inside `[1, maxLevel]`
 * that carry NO reward. #347's acceptance check — empty for the shipped
 * ladder on every track, with or without the gates.
 */
export function milestoneBandGaps(ladder: readonly MilestoneReward[], maxLevel = 100): number[] {
  const gaps: number[] = [];
  for (let start = 1; start <= maxLevel; start += MILESTONE_BAND_LEVELS) {
    const end = Math.min(maxLevel, start + MILESTONE_BAND_LEVELS - 1);
    // Band 1–5 counts the L5 title; L1 itself is where everyone starts.
    if (!ladder.some((r) => r.level >= start && r.level <= end)) gaps.push(start);
  }
  return gaps;
}

/** The rewards waiting at the NEXT milestone level above `level` (null past the ladder). */
export function nextMilestone(
  level: number,
  gates: readonly LevelGate[],
  track: RankTrack
): { level: number; rewards: MilestoneReward[] } | null {
  const ladder = milestoneLadder(gates, track);
  const next = ladder.find((r) => r.level > level);
  if (!next) return null;
  return { level: next.level, rewards: ladder.filter((r) => r.level === next.level) };
}

// ---------------------------------------------------------------------------
// Legend ranks past the cap. Display name is "Legend"; `paragon` is the internal identifier only so the +900 alignment tier keeps "Paragon".
// ---------------------------------------------------------------------------

/** One-path accessor (configs stored before the knob landed read the default). */
export function paragonXpStepOf(config: Pick<ProgressionConfig, "curve" | "paragonXpStep">): number {
  const step = config.paragonXpStep;
  return typeof step === "number" && Number.isFinite(step) && step > 0 ? step : DEFAULT_PARAGON_XP_STEP;
}

export interface ParagonProgress {
  /** 0 until the captain has banked a full step past the cap. */
  rank: number;
  /** XP banked toward the next Legend rank (0 below the cap). */
  xpIntoRank: number;
  xpStep: number;
}

/**
 * Legend rank for a captain's season XP. Uncapped curves have no "past the
 * cap", so they never earn Legend.
 */
export function paragonProgress(xp: number, config: Pick<ProgressionConfig, "curve" | "paragonXpStep">): ParagonProgress {
  const xpStep = paragonXpStepOf(config);
  const { maxLevel } = config.curve;
  if (maxLevel === null) return { rank: 0, xpIntoRank: 0, xpStep };
  const past = Math.max(0, xp) - xpForLevel(maxLevel, config.curve);
  if (past <= 0) return { rank: 0, xpIntoRank: 0, xpStep };
  return { rank: Math.floor(past / xpStep), xpIntoRank: past % xpStep, xpStep };
}

/**
 * Legend 40 (#377): the exclusive rank title. It REPLACES the L100 title on
 * the captain's track for the rest of the season (cosmetic; derived like
 * every other title). `cosmetic.legend40` in legend.ts reads this constant —
 * the one copy of the rank.
 */
export const LEGEND_TITLE_MIN_RANK = 40;
export const LEGEND_TITLES: Readonly<Record<RankTrack, string>> = {
  lawful: "Eternal Guardian",
  neutral: "Legend Eternal",
  outlaw: "Undying Scourge",
};

/** The title a captain wears: the Legend 40 title once earned, else the level ladder's. */
export function displayTitleFor(level: number, track: RankTrack, legendRank: number): string {
  return legendRank >= LEGEND_TITLE_MIN_RANK ? LEGEND_TITLES[track] : rankTitleFor(level, track);
}

/** The numbered Legend badge (null at rank 0). */
export function paragonBadge(rank: number): MilestoneBadge | null {
  if (rank < 1) return null;
  return { key: `paragon:${rank}`, label: `Legend ${rank}`, icon: "💠", level: rank };
}

// ---------------------------------------------------------------------------
// The assembled identity — what profiles and boards render
// ---------------------------------------------------------------------------

export interface CaptainIdentity {
  rankTitle: string;
  rankTrack: RankTrack;
  paragon: ParagonProgress;
  /** Level badges earned + the Legend badge, in that order. */
  badges: MilestoneBadge[];
}

export function captainIdentity(
  captain: { level: number; xp: number; alignment: number },
  config: {
    progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">;
    factions?: Pick<FactionConfig, "dockingHostileThreshold">;
  }
): CaptainIdentity {
  const rankTrack = rankTrackOf(captain.alignment, config.factions);
  const paragon = paragonProgress(captain.xp, config.progression);
  const badge = paragonBadge(paragon.rank);
  return {
    rankTitle: displayTitleFor(captain.level, rankTrack, paragon.rank),
    rankTrack,
    paragon,
    badges: [...levelBadgesEarned(captain.level), ...(badge ? [badge] : [])],
  };
}
