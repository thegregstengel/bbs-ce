import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, SPACING, TEXT } from '../../theme';

/**
 * SubScreen — THE page shell for anything reached from a tab (3.0 E1):
 * every port / starport page, the glossary, the season browser, the ship
 * catalog, the Captain page. Pinned header (← back · title · subtitle ·
 * value), scrolling body of Panels, optional pinned footer.
 */
export interface SubScreenProps {
  title: string;
  emoji?: string;
  subtitle?: string;
  value?: React.ReactNode;
  onBack: () => void;
  backLabel?: string;
  headerRight?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  scroll?: boolean;
  bodyStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

export const SubScreen: React.FC<SubScreenProps> = ({
  title,
  emoji,
  subtitle,
  value,
  onBack,
  backLabel = 'Back',
  headerRight,
  children,
  footer,
  scroll = true,
  bodyStyle,
  testID,
}) => (
  <View style={styles.container} testID={testID}>
    <View style={styles.header}>
      <TouchableOpacity onPress={onBack} style={styles.back} accessibilityRole="button" accessibilityLabel={backLabel} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
        <Text style={styles.backText}>← {backLabel}</Text>
      </TouchableOpacity>
      <View style={styles.titleRow}>
        <View style={styles.titleWrap}>
          <Text style={styles.title} numberOfLines={1}>
            {emoji ? `${emoji} ` : ''}
            {title}
          </Text>
          {subtitle ? <Text style={styles.subtitle} numberOfLines={1}>{subtitle}</Text> : null}
        </View>
        {value !== undefined && value !== null ? (
          typeof value === 'string' || typeof value === 'number' ? <Text style={styles.value}>{value}</Text> : value
        ) : null}
        {headerRight}
      </View>
    </View>
    {scroll ? (
      <ScrollView style={styles.body} contentContainerStyle={[styles.bodyContent, bodyStyle]} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        {children}
      </ScrollView>
    ) : (
      <View style={[styles.body, bodyStyle]}>{children}</View>
    )}
    {footer ? <View style={styles.footer}>{footer}</View> : null}
  </View>
);

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { paddingHorizontal: SPACING.LG, paddingTop: SPACING.SM, paddingBottom: SPACING.SM, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  back: { alignSelf: 'flex-start', marginBottom: 6 },
  backText: { color: COLORS.TEAL, fontSize: 13, fontWeight: '600' },
  titleRow: { flexDirection: 'row', alignItems: 'center' },
  titleWrap: { flex: 1, minWidth: 0, marginRight: SPACING.SM },
  title: { ...TEXT.PAGE_TITLE },
  subtitle: { ...TEXT.SECTION, marginTop: 2 },
  value: { ...TEXT.PANEL_VALUE, fontSize: 14, flexShrink: 1 },
  body: { flex: 1 },
  bodyContent: { padding: SPACING.LG, paddingBottom: SPACING.XXL },
  footer: { padding: SPACING.LG, borderTopWidth: 1, borderTopColor: COLORS.BORDER },
});
