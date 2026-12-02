import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, RADIUS, SPACING } from '../../theme';

/**
 * SegmentedTabs — THE in-screen tab strip / chip row (3.0 E1). Used by Nav
 * (Nav · Dock · Planet), Ship (Missions · Stats · Bridge), Planet, Comms
 * channels, leaderboard boards, feed filters. Scrolls horizontally when it
 * overflows; a badge shows an unread/pending count.
 */
export interface SegmentedTab<T extends string = string> {
  id: T;
  label: string;
  emoji?: string;
  badge?: number;
  disabled?: boolean;
}

export interface SegmentedTabsProps<T extends string = string> {
  tabs: ReadonlyArray<SegmentedTab<T>>;
  active: T;
  onChange: (id: T) => void;
  /** 'strip' = underlined tab bar (screens); 'chips' = pill row (filters). */
  variant?: 'strip' | 'chips';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function SegmentedTabs<T extends string>({ tabs, active, onChange, variant = 'strip', style, testID }: SegmentedTabsProps<T>) {
  const chips = variant === 'chips';
  return (
    <View style={[chips ? styles.chipBar : styles.strip, style]} testID={testID}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.content}>
        {tabs.map((t) => {
          const on = t.id === active;
          return (
            <TouchableOpacity
              key={t.id}
              onPress={() => !t.disabled && onChange(t.id)}
              disabled={t.disabled}
              style={[chips ? styles.chip : styles.tab, on && (chips ? styles.chipOn : styles.tabOn), t.disabled && styles.disabled]}
              accessibilityRole="tab"
              accessibilityState={{ selected: on, disabled: !!t.disabled }}
              accessibilityLabel={t.label}
            >
              <Text style={[chips ? styles.chipText : styles.tabText, on && styles.textOn]} numberOfLines={1}>
                {t.emoji ? `${t.emoji} ` : ''}
                {t.label}
              </Text>
              {t.badge ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>{t.badge > 99 ? '99+' : t.badge}</Text>
                </View>
              ) : null}
            </TouchableOpacity>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { borderBottomWidth: 1, borderBottomColor: COLORS.BORDER, marginBottom: SPACING.MD },
  chipBar: { marginBottom: SPACING.MD },
  content: { flexDirection: 'row', alignItems: 'center' },
  tab: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 14, borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabOn: { borderBottomColor: COLORS.TEAL },
  tabText: { color: COLORS.TEXT_SECONDARY, fontSize: 13, fontWeight: '600' },
  chip: { flexDirection: 'row', alignItems: 'center', paddingVertical: 6, paddingHorizontal: 12, borderRadius: RADIUS.PILL, backgroundColor: COLORS.SURFACE_DEEP, marginRight: SPACING.SM },
  chipOn: { backgroundColor: COLORS.SURFACE_RAISED },
  chipText: { color: COLORS.TEXT_SECONDARY, fontSize: 12, fontWeight: '600' },
  textOn: { color: COLORS.TEAL },
  disabled: { opacity: 0.4 },
  badge: { marginLeft: 6, minWidth: 18, height: 18, borderRadius: 9, backgroundColor: COLORS.GOLD, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  badgeText: { color: COLORS.TEXT_ON_PRIMARY, fontSize: 10, fontWeight: '700' },
});
