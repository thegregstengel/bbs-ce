/**
 * Prestige — meta-social spec §5 (signed 2026-07-08).
 *
 * ═══════════════════════ FAIRNESS CONTRACT ═══════════════════════
 * Everything in this file is PURELY COSMETIC. No title, tier, award,
 * or rank may EVER feed a ship stat, credit amount, turn count, combat
 * roll, price, or reputation. Every season starts mechanically identical
 * for everyone, permanently. (v1's contract, adopted verbatim.)
 *
 * Enforced by apps/game/src/__tests__/prestige-read-sites.test.ts, which
 * walks the game, worker, jobs and domain sources and fails if any file
 * off its allow-list touches this module's derivation, users.lifetime_stats,
 * user_awards or season_summaries. A new reader must be display-only or
 * write-only and be added there with a reason.
 * ═════════════════════════════════════════════════════════════════
 *
 * One copy (spec: kills v1's hand-synced client mirror, #1279). Derivation
 * is a pure function of account lifetime stats + earned awards.
 */
import { rankTitleFor, type RankTrack } from "./ranks.js";

export interface LifetimeTitle {
  key: string;
  name: string;
  /** lifetime stat key the threshold reads. */
  stat: string;
  threshold: number;
}

/** v1's 19 lifetime titles (thresholds inclusive). */
export const LIFETIME_TITLES: LifetimeTitle[] = [
  { key: "millionaire", name: "Millionaire", stat: "creditsEarned", threshold: 1_000_000 },
  { key: "multimillionaire", name: "Multimillionaire", stat: "creditsEarned", threshold: 10_000_000 },
  { key: "billionaire", name: "Billionaire", stat: "creditsEarned", threshold: 1_000_000_000 },
  { key: "gunner", name: "Gunner", stat: "kills", threshold: 25 },
  { key: "centurion", name: "Centurion", stat: "kills", threshold: 100 },
  { key: "deadeye", name: "Deadeye", stat: "kills", threshold: 500 },
  { key: "duelist", name: "Duelist", stat: "pvpWins", threshold: 10 },
  { key: "gladiator", name: "Gladiator", stat: "pvpWins", threshold: 50 },
  { key: "wayfarer", name: "Wayfarer", stat: "sectorsExplored", threshold: 1_000 },
  { key: "cartographer", name: "Cartographer", stat: "sectorsExplored", threshold: 5_000 },
  { key: "trader", name: "Trader", stat: "tradesCompleted", threshold: 500 },
  { key: "merchant_prince", name: "Merchant Prince", stat: "tradesCompleted", threshold: 2_500 },
  { key: "contractor", name: "Contractor", stat: "missionsCompleted", threshold: 50 },
  { key: "taskmaster", name: "Taskmaster", stat: "missionsCompleted", threshold: 250 },
  { key: "headhunter", name: "Headhunter", stat: "bountiesCollected", threshold: 10 },
  { key: "manhunter", name: "Manhunter", stat: "bountiesCollected", threshold: 50 },
  { key: "decorated", name: "Decorated", stat: "awardsEarned", threshold: 3 },
  { key: "distinguished", name: "Distinguished", stat: "awardsEarned", threshold: 8 },
  { key: "hall_of_famer", name: "Hall of Famer", stat: "awardsEarned", threshold: 15 },
];

export interface PrestigeTier {
  key: string;
  name: string;
  icon: string;
  /** Earned lifetime titles required. */
  titlesRequired: number;
}

/** v1's 7 tiers (Drifter→Mythic at 0/1/3/6/9/12/15 titles). */
export const PRESTIGE_TIERS: PrestigeTier[] = [
  { key: "drifter", name: "Drifter", icon: "🌑", titlesRequired: 0 },
  { key: "spacer", name: "Spacer", icon: "🌘", titlesRequired: 1 },
  { key: "voyager", name: "Voyager", icon: "🌗", titlesRequired: 3 },
  { key: "veteran", name: "Veteran", icon: "🌖", titlesRequired: 6 },
  { key: "ace", name: "Ace", icon: "🌕", titlesRequired: 9 },
  { key: "legend", name: "Legend", icon: "⭐", titlesRequired: 12 },
  { key: "mythic", name: "Mythic", icon: "🌟", titlesRequired: 15 },
];

export interface SeasonAwardDef {
  category: string;
  label: string;
  icon: string;
}

/** v1's season-end medal set (9 category + 3 podium + corp champion). */
export const SEASON_AWARDS: SeasonAwardDef[] = [
  { category: "credits", label: "Tycoon", icon: "💰" },
  { category: "xp", label: "Grand Admiral", icon: "⭐" },
  { category: "kills", label: "Warlord", icon: "⚔️" },
  { category: "planetsOwned", label: "Planet Baron", icon: "🌍" },
  { category: "missionsCompleted", label: "Mission Master", icon: "📋" },
  { category: "sectorsVisited", label: "Trailblazer", icon: "🗺️" },
  { category: "achiever", label: "Overachiever", icon: "🎯" },
  { category: "bountiesCollected", label: "Bounty Hunter", icon: "🏴‍☠️" },
  { category: "longestStreak", label: "Iron Will", icon: "🔥" },
  // Log-derived (missions follow-up: end-game stats ride the game log —
  // categories the stat counters never tracked).
  { category: "log_travels", label: "The Wayfarer's Crown", icon: "🧭" },
  { category: "log_trades", label: "Market Mover", icon: "📈" },
  { category: "log_sieges", label: "Siege Engine", icon: "🏰" },
  { category: "podium_1", label: "Season Champion", icon: "🥇" },
  { category: "podium_2", label: "Runner-Up", icon: "🥈" },
  { category: "podium_3", label: "Podium", icon: "🥉" },
  { category: "corp_champion", label: "Corp Champion", icon: "🛡️" },
  // ── Next-season rules (pinned per galaxy — season-scoring.ts) ──────────
  // Granted ONLY when the galaxy's pinned season_scoring row turns them on;
  // the classic loop below skips them (no CATEGORY_STATS reader).
  // #391: Galactic Dominion — top solo Dominion, and every member of the top Dominion corp.
  { category: "dominion", label: "Galactic Dominion", icon: "🌌" },
  { category: "dominion_corp", label: "Galactic Dominion — Corp", icon: "🏴" },
  // #389: one podium per economy. Legend = the past-L100 ranks (#444; ids `paragon*`).
  { category: "legend_leader", label: "Legend Leader", icon: "💠" },
  { category: "protection_racket", label: "Protection Racket", icon: "💼" },
  { category: "colonist", label: "Colonist", icon: "🪐" },
];

export interface PrestigeProfile {
  titles: LifetimeTitle[];
  tier: PrestigeTier;
  levelRank: string;
}

/**
 * Pure derivation from account lifetime stats (+ trophy count) and current
 * level. `levelRank` is the rank title on the captain's alignment track
 * (ranks.ts RANK_TITLES — the one copy; #346).
 */
export function derivePrestige(
  lifetimeStats: Record<string, number>,
  awardsEarned: number,
  level: number,
  track: RankTrack = "neutral"
): PrestigeProfile {
  const stats: Record<string, number> = { ...lifetimeStats, awardsEarned };
  const titles = LIFETIME_TITLES.filter((t) => (stats[t.stat] ?? 0) >= t.threshold);
  const tier = [...PRESTIGE_TIERS].reverse().find((t) => titles.length >= t.titlesRequired) ?? PRESTIGE_TIERS[0]!;
  const levelRank = rankTitleFor(level, track);
  return { titles, tier, levelRank };
}

// ---------------------------------------------------------------------------
// Season-end ceremony (spec §5): summary compilation — pure, endSeason feeds
// it player rows and standings, it returns the record + medal assignments.
// ---------------------------------------------------------------------------

export interface CeremonyPlayer {
  playerId: string;
  handle: string;
  corpId: string | null;
  xp: number;
  credits: number;
  bankCredits: number;
  stats: Record<string, number>;
  /** Aggregated from game_log at season end (action counts). Optional —
   * a caller without logs still compiles the classic ceremony. */
  logStats?: { travels?: number; trades?: number; sieges?: number };
  /** Season Dominion total (#390) — read only when `rules.dominionCounts`. */
  dominion?: number;
  /** Legend rank past the level cap (#444, from legendRankOf) — read only when `rules.economyAwards`. */
  legendRank?: number;
}

/** Next-season ceremony rules (season_scoring flags; absent = the classic ceremony). */
export interface CeremonyRules {
  dominionCounts?: boolean;
  economyAwards?: boolean;
  /** corpId → port levy that corp collected this season (#389 Protection Racket). */
  levyByCorp?: ReadonlyMap<string, number>;
}

export interface CeremonyStanding {
  playerId: string;
  handle: string;
  score: number;
  xp: number;
  credits: number;
}

export interface CategoryWinner {
  category: string;
  label: string;
  icon: string;
  playerId: string;
  handle: string;
  value: number;
}

export interface SeasonCeremony {
  headline: string;
  categoryWinners: CategoryWinner[];
  topBoard: CeremonyStanding[];
  /** Every member of the top-scoring corp earns Corp Champion. */
  corpChampion: { corpId: string; memberPlayerIds: string[] } | null;
  /** playerId → award medals earned (category + podium + corp champion). */
  medals: Map<string, CategoryWinner[]>;
}

/** How each SEASON_AWARDS category reads a player (v1 mapping, pg stat names). */
const CATEGORY_STATS: Record<string, (p: CeremonyPlayer) => number> = {
  credits: (p) => p.credits + p.bankCredits,
  xp: (p) => p.xp,
  kills: (p) => p.stats.kills ?? 0,
  planetsOwned: (p) => p.stats.planetsColonized ?? 0,
  missionsCompleted: (p) => p.stats.missionsCompleted ?? 0,
  sectorsVisited: (p) => p.stats.sectorsExplored ?? 0,
  achiever: (p) => p.stats.goalsCompleted ?? 0,
  bountiesCollected: (p) => p.stats.bountiesCollected ?? 0,
  longestStreak: (p) => p.stats.longestStreak ?? 0,
  log_travels: (p) => p.logStats?.travels ?? 0,
  log_trades: (p) => p.logStats?.trades ?? 0,
  log_sieges: (p) => p.logStats?.sieges ?? 0,
};

export function compileSeasonCeremony(input: {
  seasonName: string;
  players: CeremonyPlayer[];
  standings: CeremonyStanding[];
  warWinner: string | null;
  rules?: CeremonyRules;
}): SeasonCeremony {
  const medals = new Map<string, CategoryWinner[]>();
  const grant = (playerId: string, medal: CategoryWinner) => {
    medals.set(playerId, [...(medals.get(playerId) ?? []), medal]);
  };

  // 9 category medals — a category with a zero-value top goes unawarded.
  const categoryWinners: CategoryWinner[] = [];
  for (const def of SEASON_AWARDS) {
    const read = CATEGORY_STATS[def.category];
    if (!read) continue; // podium/corp champion handled below
    let best: CeremonyPlayer | null = null;
    let bestValue = 0;
    for (const p of input.players) {
      const value = read(p);
      if (value > bestValue) {
        best = p;
        bestValue = value;
      }
    }
    if (!best) continue;
    const medal: CategoryWinner = { category: def.category, label: def.label, icon: def.icon, playerId: best.playerId, handle: best.handle, value: bestValue };
    categoryWinners.push(medal);
    grant(best.playerId, medal);
  }

  // 3 podium medals from the standings.
  for (let i = 0; i < 3 && i < input.standings.length; i++) {
    const def = SEASON_AWARDS.find((a) => a.category === `podium_${i + 1}`)!;
    const s = input.standings[i]!;
    const medal: CategoryWinner = { category: def.category, label: def.label, icon: def.icon, playerId: s.playerId, handle: s.handle, value: s.score };
    categoryWinners.push(medal);
    grant(s.playerId, medal);
  }

  // Corp Champion: the corp whose members' summed score is highest.
  const scoreOf = new Map(input.standings.map((s) => [s.playerId, s.score]));
  const corpScores = new Map<string, number>();
  for (const p of input.players) {
    if (!p.corpId) continue;
    corpScores.set(p.corpId, (corpScores.get(p.corpId) ?? 0) + (scoreOf.get(p.playerId) ?? 0));
  }
  let corpChampion: SeasonCeremony["corpChampion"] = null;
  const bestCorp = [...corpScores.entries()].sort((a, b) => b[1] - a[1])[0];
  if (bestCorp) {
    const def = SEASON_AWARDS.find((a) => a.category === "corp_champion")!;
    const members = input.players.filter((p) => p.corpId === bestCorp[0]);
    corpChampion = { corpId: bestCorp[0], memberPlayerIds: members.map((m) => m.playerId) };
    for (const m of members) {
      grant(m.playerId, { category: def.category, label: def.label, icon: def.icon, playerId: m.playerId, handle: m.handle, value: bestCorp[1] });
    }
  }

  // ── Next-season awards (pinned rules only — the classic ceremony above is
  // untouched, so an unpinned galaxy compiles exactly what it always did).
  const rules = input.rules ?? {};
  const defOf = (category: string) => SEASON_AWARDS.find((a) => a.category === category)!;
  /** Top player by `value` (strictly positive); `tiebreak` decides equal values. */
  const topPlayer = (value: (p: CeremonyPlayer) => number, tiebreak: (p: CeremonyPlayer) => number = () => 0) => {
    let best: CeremonyPlayer | null = null;
    for (const p of input.players) {
      const v = value(p);
      if (v <= 0) continue;
      if (!best || v > value(best) || (v === value(best) && tiebreak(p) > tiebreak(best))) best = p;
    }
    return best;
  };
  const awardPlayer = (category: string, p: CeremonyPlayer | null, value: number) => {
    if (!p) return;
    const def = defOf(category);
    const medal: CategoryWinner = { category, label: def.label, icon: def.icon, playerId: p.playerId, handle: p.handle, value };
    categoryWinners.push(medal);
    grant(p.playerId, medal);
  };
  /** Every current member of the top corp by `totals` earns the medal; the summary row names its top member. */
  const awardCorp = (category: string, totals: ReadonlyMap<string, number>) => {
    const top = [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (!top) return;
    const members = input.players.filter((p) => p.corpId === top[0]);
    if (members.length === 0) return;
    const def = defOf(category);
    for (const m of members) {
      grant(m.playerId, { category, label: def.label, icon: def.icon, playerId: m.playerId, handle: m.handle, value: top[1] });
    }
    const face = [...members].sort((a, b) => (b.dominion ?? 0) - (a.dominion ?? 0) || b.xp - a.xp)[0]!;
    categoryWinners.push({ category, label: def.label, icon: def.icon, playerId: face.playerId, handle: face.handle, value: top[1] });
  };

  if (rules.dominionCounts) {
    const solo = topPlayer((p) => p.dominion ?? 0, (p) => p.xp);
    awardPlayer("dominion", solo, solo?.dominion ?? 0);
    const byCorp = new Map<string, number>();
    for (const p of input.players) {
      if (p.corpId && (p.dominion ?? 0) > 0) byCorp.set(p.corpId, (byCorp.get(p.corpId) ?? 0) + (p.dominion ?? 0));
    }
    awardCorp("dominion_corp", byCorp);
  }
  if (rules.economyAwards) {
    const legend = topPlayer((p) => p.legendRank ?? 0, (p) => p.xp);
    awardPlayer("legend_leader", legend, legend?.legendRank ?? 0);
    awardCorp("protection_racket", rules.levyByCorp ?? new Map());
    const colonist = topPlayer((p) => p.stats.planetExportBanked ?? 0);
    awardPlayer("colonist", colonist, colonist?.stats.planetExportBanked ?? 0);
  }

  const champion = input.standings[0];
  const headline = champion
    ? `${champion.handle} conquered ${input.seasonName} — ${input.players.length} captains flew${input.warWinner ? `, the ${input.warWinner} won the war` : ""}.`
    : `${input.seasonName} ended with no survivors on the board.`;

  return { headline, categoryWinners, topBoard: input.standings.slice(0, 10), corpChampion, medals };
}
