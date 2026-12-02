/**
 * prestigeTiers — cosmetic cross-season legacy / prestige (#1255).
 *
 * FRONTEND MIRROR of functions/src/season/prestigeTiers.ts. Keep the two tables
 * IN SYNC — the backend is the source of truth (it stamps prestige into the
 * profile/recap payloads); this mirror exists so the Trophy Case card can
 * compute prestige directly from the player's own doc (lifetimeStats + awards),
 * which it already reads client-side, without an extra round-trip.
 *
 * ============================================================================
 *  ⚠️  COSMETIC ONLY — a prestige tier / lifetime title is a display badge and
 *  NOTHING else. No meta-currency, no perks, no head-starts. New seasons stay
 *  a fair, level playing field. NEVER feed anything here into a gameplay value.
 * ============================================================================
 */

export type PrestigeStatKey =
  | 'kills'
  | 'creditsEarned'
  | 'missionsCompleted'
  | 'goalsCompleted'
  | 'bountiesCollected'
  | 'pvpVictories'
  | 'tradesCompleted'
  | 'sectorsExplored'
  | 'federationKills'
  | 'pirateKills'
  | 'awardsWon';

export interface LifetimeTitleDef {
  id: string;
  label: string;
  icon: string;
  stat: PrestigeStatKey;
  threshold: number;
  description: string;
}

export interface PrestigeTierDef {
  key: string;
  name: string;
  icon: string;
  minTitles: number;
}

// ── Lifetime titles (mirror of backend LIFETIME_TITLES) ──────────────────
export const LIFETIME_TITLES: readonly LifetimeTitleDef[] = [
  { id: 'wealth-1', label: 'Millionaire',      icon: '💵', stat: 'creditsEarned', threshold: 1_000_000,     description: 'Earn 1,000,000 credits across all seasons' },
  { id: 'wealth-2', label: 'Multimillionaire', icon: '💰', stat: 'creditsEarned', threshold: 25_000_000,    description: 'Earn 25,000,000 credits across all seasons' },
  { id: 'wealth-3', label: 'Billionaire',      icon: '🤑', stat: 'creditsEarned', threshold: 1_000_000_000, description: 'Earn 1,000,000,000 credits across all seasons' },

  { id: 'kills-1', label: 'Gunner',    icon: '🔫', stat: 'kills', threshold: 25,  description: 'Destroy 25 ships across all seasons' },
  { id: 'kills-2', label: 'Centurion', icon: '⚔️', stat: 'kills', threshold: 100, description: 'Destroy 100 ships across all seasons' },
  { id: 'kills-3', label: 'Deadeye',   icon: '💀', stat: 'kills', threshold: 500, description: 'Destroy 500 ships across all seasons' },

  { id: 'pvp-1', label: 'Duelist',   icon: '🗡️', stat: 'pvpVictories', threshold: 25,  description: 'Win 25 PvP battles across all seasons' },
  { id: 'pvp-2', label: 'Gladiator', icon: '🛡️', stat: 'pvpVictories', threshold: 100, description: 'Win 100 PvP battles across all seasons' },

  { id: 'explore-1', label: 'Wayfarer',     icon: '🧭', stat: 'sectorsExplored', threshold: 250,  description: 'Explore 250 sectors across all seasons' },
  { id: 'explore-2', label: 'Cartographer', icon: '🗺️', stat: 'sectorsExplored', threshold: 1000, description: 'Explore 1,000 sectors across all seasons' },

  { id: 'trade-1', label: 'Trader',          icon: '📦', stat: 'tradesCompleted', threshold: 250,  description: 'Complete 250 trades across all seasons' },
  { id: 'trade-2', label: 'Merchant Prince', icon: '💱', stat: 'tradesCompleted', threshold: 1000, description: 'Complete 1,000 trades across all seasons' },

  { id: 'mission-1', label: 'Contractor', icon: '📋', stat: 'missionsCompleted', threshold: 100, description: 'Complete 100 missions across all seasons' },
  { id: 'mission-2', label: 'Taskmaster', icon: '📜', stat: 'missionsCompleted', threshold: 500, description: 'Complete 500 missions across all seasons' },

  { id: 'bounty-1', label: 'Headhunter', icon: '🎯', stat: 'bountiesCollected', threshold: 25,  description: 'Collect 25 bounties across all seasons' },
  { id: 'bounty-2', label: 'Manhunter',  icon: '🏴‍☠️', stat: 'bountiesCollected', threshold: 100, description: 'Collect 100 bounties across all seasons' },

  { id: 'decor-1', label: 'Decorated',     icon: '🎖️', stat: 'awardsWon', threshold: 1,  description: 'Earn your first season medal' },
  { id: 'decor-2', label: 'Distinguished', icon: '🏅', stat: 'awardsWon', threshold: 5,  description: 'Earn 5 season medals' },
  { id: 'decor-3', label: 'Hall of Famer', icon: '🏛️', stat: 'awardsWon', threshold: 15, description: 'Earn 15 season medals' },
];

// ── Prestige tiers (mirror of backend PRESTIGE_TIERS) ────────────────────
export const PRESTIGE_TIERS: readonly PrestigeTierDef[] = [
  { key: 'drifter', name: 'Drifter', icon: '🌑', minTitles: 0 },
  { key: 'spacer',  name: 'Spacer',  icon: '🌘', minTitles: 1 },
  { key: 'voyager', name: 'Voyager', icon: '🌗', minTitles: 3 },
  { key: 'veteran', name: 'Veteran', icon: '🌖', minTitles: 5 },
  { key: 'ace',     name: 'Ace',     icon: '🌕', minTitles: 8 },
  { key: 'legend',  name: 'Legend',  icon: '⭐', minTitles: 12 },
  { key: 'mythic',  name: 'Mythic',  icon: '🌟', minTitles: 16 },
];

export interface EarnedTitle {
  id: string;
  label: string;
  icon: string;
  stat: PrestigeStatKey;
  threshold: number;
  value: number;
}

export interface PrestigeResult {
  tier: PrestigeTierDef;
  nextTier: { key: string; name: string; icon: string; titlesToGo: number } | null;
  titleCount: number;
  titles: EarnedTitle[];
}

function resolveStat(
  stat: PrestigeStatKey,
  lifetimeStats: Record<string, number> | null | undefined,
  awardsCount: number,
): number {
  if (stat === 'awardsWon') return awardsCount || 0;
  const v = lifetimeStats?.[stat];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Compute a player's cosmetic prestige tier + earned lifetime titles from the
 * display-only lifetime rollup and the count of persistent season medals.
 * PURE + COSMETIC — the result is a badge, never a gameplay input.
 */
export function computePrestige(
  lifetimeStats: Record<string, number> | null | undefined,
  awardsCount: number = 0,
): PrestigeResult {
  const titles: EarnedTitle[] = [];
  for (const def of LIFETIME_TITLES) {
    const value = resolveStat(def.stat, lifetimeStats, awardsCount);
    if (value >= def.threshold) {
      titles.push({
        id: def.id,
        label: def.label,
        icon: def.icon,
        stat: def.stat,
        threshold: def.threshold,
        value,
      });
    }
  }

  const titleCount = titles.length;

  let tier: PrestigeTierDef = PRESTIGE_TIERS[0];
  for (const t of PRESTIGE_TIERS) {
    if (titleCount >= t.minTitles) tier = t;
    else break;
  }

  const idx = PRESTIGE_TIERS.findIndex((t) => t.key === tier.key);
  const next = PRESTIGE_TIERS[idx + 1];
  const nextTier = next
    ? { key: next.key, name: next.name, icon: next.icon, titlesToGo: Math.max(0, next.minTitles - titleCount) }
    : null;

  return { tier, nextTier, titleCount, titles };
}
