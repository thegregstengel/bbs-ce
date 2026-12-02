import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { ACCENT, COLORS, RADIUS, SPACING, TEXT, type AccentKey } from '../../theme';

/**
 * StatusBanner — one-line status with ONE action slot (3.0 E1). Replaces the
 * ~12 one-off banners (landed, immune, offline, season ended, depleted
 * defenses, planet ownership, black-market warning, reputation band…).
 *
 * Tinted with the accent at low alpha, 3px accent bar, title + optional
 * detail, optional action button (right) and optional dismiss ✕.
 * Banners are pinned: never hideable, never collapsible (E8 registry).
 */
export interface StatusBannerProps {
  accent?: AccentKey;
  emoji?: string;
  title: string;
  detail?: string;
  action?: { label: string; onPress: () => void | Promise<void>; busy?: boolean; disabled?: boolean };
  onDismiss?: () => void;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

function tint(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const StatusBanner: React.FC<StatusBannerProps> = ({
  accent = 'info',
  emoji,
  title,
  detail,
  action,
  onDismiss,
  onPress,
  style,
  testID,
}) => {
  const colour = ACCENT[accent];
  const Wrapper: React.ElementType = onPress ? TouchableOpacity : View;
  return (
    <Wrapper
      style={[styles.banner, { backgroundColor: tint(colour, 0.1), borderLeftColor: colour }, style]}
      onPress={onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      testID={testID}
    >
      <View style={styles.text}>
        <Text style={[styles.title, { color: colour }]} numberOfLines={2}>
          {emoji ? `${emoji} ` : ''}
          {title}
        </Text>
        {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      </View>
      {action ? (
        <TouchableOpacity
          style={[styles.action, { backgroundColor: colour }, (action.disabled || action.busy) && styles.actionDisabled]}
          onPress={() => void action.onPress()}
          disabled={action.disabled || action.busy}
          accessibilityRole="button"
          accessibilityLabel={action.label}
        >
          {action.busy ? <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} /> : <Text style={styles.actionText}>{action.label}</Text>}
        </TouchableOpacity>
      ) : null}
      {onDismiss ? (
        <TouchableOpacity onPress={onDismiss} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityRole="button" accessibilityLabel="Dismiss">
          <Text style={styles.dismiss}>✕</Text>
        </TouchableOpacity>
      ) : null}
    </Wrapper>
  );
};

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: RADIUS.MD,
    borderLeftWidth: 3,
    paddingVertical: 10,
    paddingHorizontal: SPACING.MD,
    marginBottom: SPACING.MD,
  },
  text: { flex: 1, minWidth: 0, marginRight: SPACING.SM },
  title: { fontSize: 13, fontWeight: '700' },
  detail: { ...TEXT.ROW_DETAIL, marginTop: 2 },
  action: { borderRadius: RADIUS.SM, paddingHorizontal: 12, paddingVertical: 7, minWidth: 64, alignItems: 'center' },
  actionDisabled: { opacity: 0.5 },
  actionText: { ...TEXT.BUTTON, fontSize: 13 },
  dismiss: { color: COLORS.TEXT_SECONDARY, fontSize: 16, fontWeight: '700', marginLeft: SPACING.SM, paddingHorizontal: 4 },
});
