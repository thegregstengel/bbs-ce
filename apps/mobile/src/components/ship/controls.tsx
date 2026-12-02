import React from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View, type StyleProp, type TextInputProps, type ViewStyle } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';

/**
 * Ship-tab form controls (3.0 E3, #509). The primitives in components/ui
 * cover Panels, Rows and banners; the Ship and Corps surfaces also need a
 * full-width button, a text field, a chip picker and a quantity stepper.
 * One token-only copy here — the lead hoists them into components/ui once
 * the four tab passes have landed and the shapes have settled.
 */

export const ActionButton: React.FC<{
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: 'primary' | 'danger' | 'ghost';
  style?: StyleProp<ViewStyle>;
}> = ({ label, onPress, disabled, tone = 'primary', style }) => (
  <TouchableOpacity
    style={[styles.button, tone === 'danger' && styles.buttonDanger, tone === 'ghost' && styles.buttonGhost, disabled && styles.disabled, style]}
    onPress={onPress}
    disabled={disabled}
    accessibilityRole="button"
    accessibilityLabel={label}
  >
    <Text style={[styles.buttonText, tone === 'ghost' && styles.buttonGhostText]}>{label}</Text>
  </TouchableOpacity>
);

/** Inline teal text link ("Retry", "Load older entries", "Cancel"). */
export const TextLink: React.FC<{ label: string; onPress: () => void; disabled?: boolean; tone?: 'primary' | 'dim' | 'danger'; style?: StyleProp<ViewStyle> }> = ({
  label,
  onPress,
  disabled,
  tone = 'primary',
  style,
}) => (
  <TouchableOpacity onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={label} style={[disabled && styles.disabled, style]}>
    <Text style={[styles.link, tone === 'dim' && styles.linkDim, tone === 'danger' && styles.linkDanger]}>{label}</Text>
  </TouchableOpacity>
);

export const TextField: React.FC<TextInputProps & { label?: string }> = ({ label, style, ...rest }) => (
  <View style={styles.fieldWrap}>
    {label ? <Text style={styles.fieldLabel}>{label}</Text> : null}
    <TextInput placeholderTextColor={COLORS.TEXT_PLACEHOLDER} {...rest} style={[styles.field, style]} />
  </View>
);

export function ChoiceChips<T extends string>({
  options,
  value,
  onChange,
  disabledKeys,
}: {
  options: ReadonlyArray<{ key: T; label: string; detail?: string }>;
  value: T | null;
  onChange: (key: T) => void;
  disabledKeys?: ReadonlyArray<T>;
}) {
  return (
    <View style={styles.chipRow}>
      {options.map((o) => {
        const on = o.key === value;
        const off = disabledKeys?.includes(o.key) ?? false;
        return (
          <TouchableOpacity
            key={o.key}
            style={[styles.chip, on && styles.chipOn, off && styles.disabled]}
            onPress={() => onChange(o.key)}
            disabled={off}
            accessibilityRole="button"
            accessibilityState={{ selected: on, disabled: off }}
            accessibilityLabel={o.label}
          >
            <Text style={[styles.chipText, on && styles.chipTextOn]}>{o.label}</Text>
            {o.detail ? <Text style={styles.chipDetail}>{o.detail}</Text> : null}
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/**
 * Quantity stepper (−  n  +  Max). `onHoldStart`/`onHoldEnd` make the +/−
 * buttons repeat while held (the ordnance deploy picker); without them a
 * press steps once. `editable` swaps the number for a text input.
 */
export const QtyStepper: React.FC<{
  value: number;
  max: number;
  onChange: (next: number) => void;
  onHoldStart?: (delta: number) => void;
  onHoldEnd?: () => void;
  editable?: boolean;
}> = ({ value, max, onChange, onHoldStart, onHoldEnd, editable }) => {
  const clamp = (n: number) => Math.max(1, Math.min(Math.max(1, max), n));
  const stepProps = (delta: number) =>
    onHoldStart && onHoldEnd
      ? { onPressIn: () => onHoldStart(delta), onPressOut: onHoldEnd }
      : { onPress: () => onChange(clamp(value + delta)) };
  return (
    <View style={styles.qtyRow}>
      <TouchableOpacity style={styles.qtyBtn} {...stepProps(-1)} accessibilityRole="button" accessibilityLabel="Fewer">
        <Text style={styles.qtyBtnText}>−</Text>
      </TouchableOpacity>
      {editable ? (
        <TextInput
          style={styles.qtyInput}
          value={String(value)}
          onChangeText={(t) => {
            const n = parseInt(t.replace(/[^0-9]/g, ''), 10);
            onChange(isNaN(n) ? 1 : clamp(n));
          }}
          keyboardType="number-pad"
          maxLength={4}
          selectTextOnFocus
        />
      ) : (
        <Text style={styles.qtyValue}>{value}</Text>
      )}
      <TouchableOpacity style={styles.qtyBtn} {...stepProps(1)} accessibilityRole="button" accessibilityLabel="More">
        <Text style={styles.qtyBtnText}>+</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.qtyMax} onPress={() => onChange(clamp(max))} accessibilityRole="button" accessibilityLabel="Max">
        <Text style={styles.qtyMaxText}>Max</Text>
      </TouchableOpacity>
    </View>
  );
};

/** Dim italic hint under a control. */
export const Hint: React.FC<{ children: React.ReactNode; tone?: 'dim' | 'danger' | 'attention' | 'info'; style?: StyleProp<ViewStyle> }> = ({ children, tone = 'dim', style }) => (
  <Text style={[styles.hint, tone === 'danger' && styles.hintDanger, tone === 'attention' && styles.hintAttention, tone === 'info' && styles.hintInfo, style]}>{children}</Text>
);

const styles = StyleSheet.create({
  button: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingVertical: 10, paddingHorizontal: SPACING.LG, alignItems: 'center', marginTop: SPACING.SM },
  buttonDanger: { backgroundColor: COLORS.RED },
  buttonGhost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: COLORS.BORDER },
  buttonText: { ...TEXT.BUTTON },
  buttonGhostText: { color: COLORS.TEXT_PRIMARY },
  disabled: { opacity: 0.5 },
  link: { color: COLORS.TEAL, fontSize: 13, fontWeight: '600', paddingVertical: 4 },
  linkDim: { color: COLORS.TEXT_SECONDARY },
  linkDanger: { color: COLORS.RED },
  fieldWrap: { marginBottom: SPACING.SM },
  fieldLabel: { ...TEXT.SECTION, marginBottom: 4 },
  field: { backgroundColor: COLORS.BACKGROUND, borderWidth: 1, borderColor: COLORS.BORDER, borderRadius: RADIUS.SM, paddingHorizontal: SPACING.MD, paddingVertical: 9, color: COLORS.TEXT_PRIMARY, fontSize: 14 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: SPACING.XS },
  chip: { paddingVertical: 6, paddingHorizontal: 10, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER, backgroundColor: COLORS.BACKGROUND },
  chipOn: { borderColor: COLORS.TEAL, backgroundColor: COLORS.SURFACE_RAISED },
  chipText: { color: COLORS.TEXT_SECONDARY, fontSize: 12, fontWeight: '600' },
  chipTextOn: { color: COLORS.TEAL },
  chipDetail: { ...TEXT.DIM, fontSize: 10, marginTop: 2 },
  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginVertical: SPACING.SM },
  qtyBtn: { width: 34, height: 34, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.TEAL, alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { color: COLORS.TEAL, fontSize: 18, fontWeight: '700' },
  qtyValue: { color: COLORS.TEXT_PRIMARY, fontSize: 15, fontWeight: '700', minWidth: 36, textAlign: 'center' },
  qtyInput: { color: COLORS.TEXT_PRIMARY, fontSize: 15, fontWeight: '700', flexShrink: 1, minWidth: 48, textAlign: 'center', paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  qtyMax: { paddingHorizontal: 10, paddingVertical: 7, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER },
  qtyMaxText: { color: COLORS.TEXT_SECONDARY, fontSize: 12, fontWeight: '600' },
  hint: { ...TEXT.DIM, fontStyle: 'italic', marginTop: 4, lineHeight: 15 },
  hintDanger: { color: COLORS.RED },
  hintAttention: { color: COLORS.GOLD },
  hintInfo: { color: COLORS.TEAL },
});
