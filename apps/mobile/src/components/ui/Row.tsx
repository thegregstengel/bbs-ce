import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, CONTROL, RADIUS, SPACING, TEXT } from '../../theme';

/**
 * Row — THE list row inside a Panel (3.0 E1). Leading pill (level, emoji,
 * count), title + detail, trailing value or action button. Optional press.
 *
 *   [L12]  Title                              value / [Action]
 *          detail · detail
 */
export interface RowProps {
  title: string;
  /**
   * Replaces the title Text when a row's identity is itself a component
   * (E2: `PlayerTag` keeps the alignment tint + ship line on Contacts rows
   * instead of flattening the shared identity component to a string).
   * `title` still feeds accessibility.
   */
  titleNode?: React.ReactNode;
  detail?: string;
  /** Small pill on the left: "L12", "🛡️", "3". */
  pill?: string;
  /** `explored` / `unexplored` match StarNav CONTROL chart language (#584). */
  pillTone?: 'gold' | 'teal' | 'purple' | 'dim' | 'explored' | 'unexplored';
  emoji?: string;
  value?: React.ReactNode;
  action?: { label: string; onPress: () => void; disabled?: boolean; tone?: 'primary' | 'danger' | 'ghost' };
  onPress?: () => void;
  muted?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const PILL_COLOUR = {
  gold: COLORS.GOLD,
  teal: COLORS.TEAL,
  purple: COLORS.PURPLE,
  dim: COLORS.TEXT_SECONDARY,
  explored: CONTROL.explored,
  unexplored: CONTROL.unexplored,
} as const;

export const Row: React.FC<RowProps> = ({ title, titleNode, detail, pill, pillTone = 'gold', emoji, value, action, onPress, muted, style, testID }) => {
  const Wrapper: React.ElementType = onPress ? TouchableOpacity : View;
  return (
    <Wrapper style={[styles.row, muted && styles.muted, style]} onPress={onPress} accessibilityRole={onPress ? 'button' : undefined} accessibilityLabel={onPress ? title : undefined} testID={testID}>
      {pill ? (
        <View style={styles.pill}>
          <Text style={[styles.pillText, { color: PILL_COLOUR[pillTone] }]}>{pill}</Text>
        </View>
      ) : emoji ? (
        <Text style={styles.emoji}>{emoji}</Text>
      ) : null}
      <View style={styles.body}>
        {titleNode ?? <Text style={styles.title} numberOfLines={2}>{title}</Text>}
        {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      </View>
      {value !== undefined && value !== null ? (
        typeof value === 'string' || typeof value === 'number' ? <Text style={styles.value}>{value}</Text> : value
      ) : null}
      {action ? (
        <TouchableOpacity
          style={[styles.action, action.tone === 'danger' && styles.actionDanger, action.tone === 'ghost' && styles.actionGhost, action.disabled && styles.actionDisabled]}
          onPress={action.onPress}
          disabled={action.disabled}
          accessibilityRole="button"
          accessibilityLabel={action.label}
        >
          <Text style={[styles.actionText, action.tone === 'ghost' && styles.actionGhostText]}>{action.label}</Text>
        </TouchableOpacity>
      ) : null}
      {onPress && !action && value == null ? <Text style={styles.chevron}>›</Text> : null}
    </Wrapper>
  );
};

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 6 },
  muted: { opacity: 0.6 },
  pill: { backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.MD, paddingHorizontal: 8, paddingVertical: 2, marginRight: 10, minWidth: 40, alignItems: 'center' },
  pillText: { ...TEXT.PILL },
  emoji: { fontSize: 16, marginRight: 10, width: 24, textAlign: 'center' },
  body: { flex: 1, minWidth: 0 },
  title: { ...TEXT.ROW_TITLE },
  detail: { ...TEXT.ROW_DETAIL },
  value: { ...TEXT.PANEL_VALUE, marginLeft: SPACING.SM, flexShrink: 1 },
  action: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: 12, paddingVertical: 6, marginLeft: SPACING.SM },
  actionDanger: { backgroundColor: COLORS.RED },
  actionGhost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: COLORS.BORDER },
  actionGhostText: { color: COLORS.TEXT_PRIMARY },
  actionDisabled: { opacity: 0.5 },
  actionText: { ...TEXT.BUTTON, fontSize: 12 },
  chevron: { color: COLORS.TEXT_SECONDARY, fontSize: 18, marginLeft: SPACING.SM },
});
