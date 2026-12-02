import React from 'react';
import { StyleSheet } from 'react-native';
import { SPACING } from '../../theme';
import { StatusBanner } from '../ui/StatusBanner';

interface DepletedDefensesBannerProps {
  shields: number;
  fighters: number;
  torps: number;
  /**
   * Hull damage model (BBS2, hull spec §9): when hull/maxHull are provided the
   * banner warns at hull < 25% of max — the modern "you are close to losing
   * the ship" signal. Without them it falls back to the legacy 0/0/0
   * stripped-defenses rule (the v1 destruction condition, firestore path).
   */
  hull?: number;
  maxHull?: number;
  /** Optional compact variant for tighter spaces (e.g. inline above a list). */
  compact?: boolean;
}

/**
 * Ship-in-danger warning — a danger StatusBanner (3.0 E3). BBS2: renders when
 * HULL is below 25% of max — hull 0 is the only destruction path, and hull
 * never auto-heals, so this is the "get to a repair port" alarm. Legacy:
 * renders only when fully stripped (0/0/0 — v1's destruction condition). At
 * any other level it renders nothing, so it never cries wolf.
 *
 * Reused on the Ship screen (pinned above the Stats panels) and combat modals.
 */
export const DepletedDefensesBanner: React.FC<DepletedDefensesBannerProps> = ({
  shields, fighters, torps, hull, maxHull, compact,
}) => {
  const hullMode = typeof hull === 'number' && typeof maxHull === 'number' && maxHull > 0;
  const show = hullMode
    ? (hull as number) < (maxHull as number) * 0.25
    : (shields || 0) === 0 && (fighters || 0) === 0 && (torps || 0) === 0;
  if (!show) return null;

  return hullMode ? (
    <StatusBanner
      accent="danger"
      emoji="⚠️"
      title={`Hull critical — ${hull}/${maxHull}`}
      detail="Hull never regenerates; repair at a starport before it reaches 0."
      style={compact && styles.compact}
    />
  ) : (
    <StatusBanner
      accent="danger"
      emoji="⚠️"
      title="Defenses depleted"
      detail="One more lost fight destroys your ship. Repair or rearm at a starport."
      style={compact && styles.compact}
    />
  );
};

const styles = StyleSheet.create({
  compact: { paddingVertical: SPACING.SM, marginBottom: SPACING.MD },
});

export default DepletedDefensesBanner;
