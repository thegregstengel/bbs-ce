import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { panelEntry, type PanelKey } from '@bbs/contracts/ui-layout';
import { ACCENT, COLORS, SPACING, SURFACE, TEXT, type AccentKey } from '../../theme';
import { Collapsible } from './Collapsible';
import { PANEL_LONG_PRESS_MS, PanelOptionsSheet } from './PanelOptionsSheet';

/**
 * Panel — THE card (3.0 E1, #507). The Captain's Log shape, generalised:
 *
 *   ┃ 📜 Title                          value ┃   ← 3px accent, header row
 *   ┃ body…                                   ┃
 *
 * - `accent` names a MEANING (theme.ACCENT), never a colour.
 * - `value` is the live number on the right (level, count, turn cost).
 * - `collapsible` + `storageKey` fold the body with remembered state.
 * - `onPress` makes the whole card a tap-through (Captain's Log → ladder).
 * - `subtitle` is the dim 12px line under the title; `footer` the dim trailer.
 * - `panelKey` (3.0 E8, #514) names the registry row this card IS. A
 *   long-press on the header then opens the "Panel options" sheet (hide /
 *   move / fold by default / open the editor). A `storageKey` that is itself
 *   a registry key counts — every collapsible registry panel gets the sheet
 *   without a prop. The Panel stays dumb: the sheet is the only thing that
 *   reads the layout context, and it renders nothing outside the provider.
 */
export interface PanelProps {
  title: string;
  emoji?: string;
  value?: React.ReactNode;
  subtitle?: string;
  accent?: AccentKey | 'none';
  collapsible?: boolean;
  storageKey?: string;
  defaultCollapsed?: boolean;
  onPress?: () => void;
  footer?: React.ReactNode;
  /** Right-side slot beside the value (e.g. a ★ or ⓘ). */
  headerRight?: React.ReactNode;
  /** The registry key (contracts/ui-layout) for the long-press options sheet. */
  panelKey?: PanelKey;
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessibilityLabel?: string;
}

export const Panel: React.FC<PanelProps> = ({
  title,
  emoji,
  value,
  subtitle,
  accent = 'info',
  collapsible = false,
  storageKey,
  defaultCollapsed = false,
  onPress,
  footer,
  headerRight,
  panelKey,
  children,
  style,
  testID,
  accessibilityLabel,
}) => {
  const accentStyle = accent === 'none' ? styles.noAccent : { borderLeftColor: ACCENT[accent] };
  const layoutKey: PanelKey | undefined = panelKey ?? (storageKey && panelEntry(storageKey) ? (storageKey as PanelKey) : undefined);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const openOptions = layoutKey ? () => setOptionsOpen(true) : undefined;

  const header = (
    <View style={styles.header}>
      <View style={styles.titleWrap}>
        <Text style={styles.title} numberOfLines={1}>
          {emoji ? `${emoji} ` : ''}
          {title}
        </Text>
        {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
      </View>
      {value !== undefined && value !== null ? (
        typeof value === 'string' || typeof value === 'number' ? (
          <Text style={styles.value}>{value}</Text>
        ) : (
          value
        )
      ) : null}
      {headerRight}
    </View>
  );

  const body = (
    <>
      {children ? <View style={styles.body}>{children}</View> : null}
      {footer ? <Text style={styles.footer}>{footer}</Text> : null}
    </>
  );

  const sheet = layoutKey && optionsOpen ? (
    <PanelOptionsSheet panelKey={layoutKey} title={title} emoji={emoji} onClose={() => setOptionsOpen(false)} />
  ) : null;

  const inner = collapsible ? (
    <Collapsible
      header={header}
      storageKey={storageKey}
      defaultCollapsed={defaultCollapsed}
      accessibilityLabel={`${title} — ${defaultCollapsed ? 'expand' : 'collapse'}`}
      onLongPress={openOptions}
      delayLongPress={PANEL_LONG_PRESS_MS}
    >
      {body}
    </Collapsible>
  ) : (
    <>
      {openOptions && !onPress ? (
        <Pressable onLongPress={openOptions} delayLongPress={PANEL_LONG_PRESS_MS} accessibilityHint="Long press for panel options">
          {header}
        </Pressable>
      ) : (
        header
      )}
      {body}
    </>
  );

  if (onPress) {
    return (
      <TouchableOpacity
        style={[styles.card, accentStyle, style]}
        onPress={onPress}
        onLongPress={openOptions}
        delayLongPress={PANEL_LONG_PRESS_MS}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? title}
        testID={testID}
      >
        {inner}
        {sheet}
      </TouchableOpacity>
    );
  }
  return (
    <View style={[styles.card, accentStyle, style]} testID={testID} accessibilityLabel={accessibilityLabel}>
      {inner}
      {sheet}
    </View>
  );
};

/** Dim 12px label for a sub-section inside a Panel ("Next unlocks"). */
export const PanelSection: React.FC<{ title: string; style?: StyleProp<ViewStyle> }> = ({ title, style }) => (
  <Text style={[styles.section, style]}>{title}</Text>
);

const styles = StyleSheet.create({
  card: {
    ...SURFACE.panel,
    marginBottom: SPACING.MD,
    borderLeftWidth: 3,
  },
  noAccent: { borderLeftWidth: 0 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  titleWrap: { flex: 1, minWidth: 0, marginRight: SPACING.SM },
  title: { ...TEXT.PANEL_TITLE },
  subtitle: { ...TEXT.SECTION, marginTop: 2 },
  value: { ...TEXT.PANEL_VALUE, flexShrink: 1 },
  body: { marginTop: SPACING.SM },
  footer: { ...TEXT.DIM, marginTop: 6 },
  section: { ...TEXT.SECTION, marginTop: 10, marginBottom: 2, color: COLORS.TEXT_SECONDARY },
});
