import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';

/**
 * TierBadge — the opponent's tier as its OWN element (#580).
 *
 * The tier used to ride at the tail of a long "Heavy Assault Dreadnought
 * (Tier 7)" line, so in phone portrait it was the bit that got cut (Android
 * clips the last word of a tight bold line; narrow sheets ellipsize the
 * tail). A standalone chip that never shrinks keeps it readable at 320px.
 */
export const TierBadge: React.FC<{ tier: number; style?: StyleProp<ViewStyle> }> = ({ tier, style }) => (
  <View style={[styles.badge, style]} accessibilityLabel={`Tier ${tier}`}>
    <Text style={styles.text} numberOfLines={1} maxFontSizeMultiplier={1.3}>
      TIER {tier}
    </Text>
  </View>
);

/** "heavy_assault_dreadnought" → "Heavy Assault Dreadnought" (the class line without the tier). */
export const npcClassLabel = (classKey?: string): string =>
  (classKey ?? '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

const styles = StyleSheet.create({
  badge: {
    flexShrink: 0,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderRadius: RADIUS.SM,
    paddingHorizontal: SPACING.SM,
    paddingVertical: 2,
  },
  text: { ...TEXT.ROW_TITLE, fontSize: 12, fontWeight: '700', letterSpacing: 1 },
});
