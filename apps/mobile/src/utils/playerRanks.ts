/**
 * Player rank and level utilities
 * Shared utilities for displaying player ranks, level names, and progression
 */
import { rankTitleFor, rankTrackOf } from '@bbs/domain';

/**
 * The rank title for a level on the captain's alignment track (#346).
 * ONE copy: the ladder lives in @bbs/domain (RANK_TITLES). The server sends
 * the resolved title (`rankTitle`) wherever it can — pass it as `serverTitle`
 * and it wins (the galaxy's own faction config picks the track); this local
 * derivation is only the fallback for surfaces that carry level + alignment.
 * @param level - Player level (1-100; past the ladder keeps the top title)
 * @param alignment - Alignment score (-1000..1000); absent = neutral track
 */
export const getLevelName = (level: number = 1, alignment?: number, serverTitle?: string | null): string => {
  if (serverTitle) return serverTitle;
  return rankTitleFor(level, rankTrackOf(alignment ?? 0));
};

/** Display name is "Legend"; `paragon` is the internal identifier only so the +900 alignment tier keeps "Paragon".
 * "Legend 3" chip text, empty below the cap. */
export const paragonLabel = (paragon?: number | null): string =>
  paragon && paragon > 0 ? `Legend ${paragon}` : '';

/**
 * Get the rank tier color for a player level (track-independent)
 * @param level - Player level (1-100)
 * @returns Hex color string
 */
export const getLevelColor = (level: number = 1): string => {
  if (level >= 100) return '#ffd700'; // L100 - gold
  if (level >= 80) return '#c0c0c0';  // L80+ - silver
  if (level >= 60) return '#cd7f32';  // L60+ - bronze
  if (level >= 40) return '#64ffda';  // L40+ - teal
  if (level >= 25) return '#7dd3fc';  // L25+ - blue
  if (level >= 15) return '#84cc16';  // L15+ - green
  if (level >= 8) return '#8892b0';   // L8+ - gray
  if (level >= 4) return '#9ca3af';   // L4+ - light gray
  return '#6b7280';                   // L1+ - dark gray
};

/**
 * Format a large number for display (with K/M suffixes)
 * @param amount - Number to format
 * @returns Formatted string
 */
export const formatNumber = (amount: number): string => {
  if (amount >= 1000000) return `${(amount / 1000000).toFixed(1)}M`;
  if (amount >= 1000) return `${(amount / 1000).toFixed(1)}K`;
  return amount.toString();
};

/**
 * Get XP required for a specific level
 * Formula: xp = ((level - 1) ** 2) * 100
 * @param level - Target level
 * @returns Total XP required
 */
export const getXPForLevel = (level: number): number => {
  return ((level - 1) ** 2) * 100;
};

/**
 * Get level from total XP
 * Formula: level = floor(sqrt(xp / 100)) + 1
 * @param xp - Total XP
 * @returns Calculated level
 */
export const getLevelFromXP = (xp: number): number => {
  return Math.floor(Math.sqrt(xp / 100)) + 1;
};

/**
 * Get XP progress info for current level
 * @param xp - Total XP
 * @param level - Current level
 * @returns Progress information
 */
export const getXPProgress = (xp: number, level: number) => {
  const currentLevelXP = getXPForLevel(level);
  const nextLevelXP = getXPForLevel(level + 1);
  const xpForCurrentLevel = nextLevelXP - currentLevelXP;
  const xpProgress = xp - currentLevelXP;
  const progressPercent = (xpProgress / xpForCurrentLevel) * 100;

  return {
    currentLevelXP,
    nextLevelXP,
    xpForCurrentLevel,
    xpProgress,
    progressPercent,
    xpRemaining: nextLevelXP - xp,
  };
};
