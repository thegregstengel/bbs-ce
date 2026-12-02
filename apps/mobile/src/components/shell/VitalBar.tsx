import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { ACCENT, COLORS, RADIUS, SPACING, TEXT, type AccentKey } from '../../theme';

/**
 * VitalBar — a HeaderBar mini bar (3.0 E5): label · value over a 4px track.
 * Shields and hull read `value / max`; the fill turns danger-red under the
 * `criticalBelow` fraction (hull spec §9's 25% line). Pure presentation.
 *
 * Layout (#588): every call site stacks bars in an auto-height COLUMN, so the
 * root must not carry `flex: 1` (on Yoga that is flexBasis 0 along the
 * parent's main axis — the bar's own height). It stretches across instead;
 * a row parent that wants it to grow passes `style={{ flex: 1 }}` itself.
 * The label row is centre-aligned (not baseline — Android's text baseline
 * callback is the flaky path) and the value may shrink/ellipsize, the label
 * never does, so "Shields" / "Hull" / "XP" always render above the track.
 */
export interface VitalBarProps {
  label: string;
  emoji?: string;
  value: number;
  max: number;
  accent?: AccentKey;
  /** 0–1: below this fraction the fill (and value) go danger-red. */
  criticalBelow?: number;
  /** Replace the "value / max" text (e.g. "L12 · 3,400 XP to go"). */
  valueText?: string;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

export const VitalBar: React.FC<VitalBarProps> = ({
  label,
  emoji,
  value,
  max,
  accent = 'info',
  criticalBelow,
  valueText,
  style,
  accessibilityLabel,
}) => {
  const safeMax = Math.max(1, max);
  const fraction = Math.max(0, Math.min(1, value / safeMax));
  const critical = criticalBelow !== undefined && fraction < criticalBelow;
  const colour = critical ? ACCENT.danger : ACCENT[accent];
  return (
    <View style={[styles.wrap, style]} accessibilityLabel={accessibilityLabel ?? `${label} ${value} of ${max}`}>
      <View style={styles.labelRow}>
        <Text style={styles.label} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          {emoji ? `${emoji} ` : ''}
          {label}
        </Text>
        <Text style={[styles.value, critical && styles.valueCritical]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          {valueText ?? `${value.toLocaleString()}/${max.toLocaleString()}`}
        </Text>
      </View>
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${Math.round(fraction * 100)}%`, backgroundColor: colour }]} />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  // No flex here (see the header comment) — stretch across the column parent.
  wrap: { alignSelf: 'stretch', minWidth: 0 },
  labelRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 16, marginBottom: 3 },
  label: { ...TEXT.DIM, fontSize: 10, flexShrink: 0 },
  value: { ...TEXT.ROW_TITLE, fontSize: 12, flexShrink: 1, minWidth: 0, marginLeft: SPACING.SM, textAlign: 'right' },
  valueCritical: { color: COLORS.RED },
  track: { height: 4, borderRadius: RADIUS.SM, backgroundColor: COLORS.BORDER, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: RADIUS.SM },
});
