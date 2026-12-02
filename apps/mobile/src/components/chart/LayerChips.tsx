import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import type { ChartLayer } from '@bbs/contracts/schemas';
import { COLORS, RADIUS, SPACING } from '../../theme';
import { CHART_LAYERS, LAYER_LABELS, lockHint } from '../../utils/chart/layers';

/**
 * LayerChips (3.0 E11 leg 2, spec §5): the §4 layer table as a multi-toggle
 * chip row in the SegmentedTabs `chips` dress. A layer the server did not
 * unlock shows 🔒 + the level that opens it ("🔒 L2") and does not toggle —
 * the chip IS the upgrade hint ("buy Hazards", not "buy L2").
 */
export interface LayerChipsProps {
  unlocked: ReadonlyArray<ChartLayer>;
  enabled: ReadonlySet<ChartLayer>;
  onToggle: (layer: ChartLayer) => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export const LayerChips: React.FC<LayerChipsProps> = ({ unlocked, enabled, onToggle, style, testID }) => (
  <View style={[styles.bar, style]} testID={testID}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.content}>
      {CHART_LAYERS.map((layer) => {
        const open = unlocked.includes(layer);
        const on = open && enabled.has(layer);
        const label = open ? LAYER_LABELS[layer] : `🔒 ${LAYER_LABELS[layer]} ${lockHint(layer)}`;
        return (
          <TouchableOpacity
            key={layer}
            onPress={() => open && onToggle(layer)}
            disabled={!open}
            style={[styles.chip, on && styles.chipOn, !open && styles.chipLocked]}
            accessibilityRole="switch"
            accessibilityState={{ checked: on, disabled: !open }}
            accessibilityLabel={open ? `${LAYER_LABELS[layer]} layer` : `${LAYER_LABELS[layer]} layer, unlocks at StarNav ${lockHint(layer)}`}
          >
            <Text style={[styles.text, on && styles.textOn]} numberOfLines={1}>
              {label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  </View>
);

const styles = StyleSheet.create({
  bar: { marginBottom: SPACING.SM },
  content: { flexDirection: 'row', alignItems: 'center' },
  chip: {
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: RADIUS.PILL,
    backgroundColor: COLORS.BACKGROUND,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    marginRight: 6,
  },
  chipOn: { backgroundColor: COLORS.SURFACE_RAISED, borderColor: COLORS.TEAL },
  chipLocked: { opacity: 0.5 },
  text: { color: COLORS.TEXT_SECONDARY, fontSize: 11, fontWeight: '600' },
  textOn: { color: COLORS.TEAL },
});
