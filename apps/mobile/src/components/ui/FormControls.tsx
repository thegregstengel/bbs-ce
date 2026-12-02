import React from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';

/**
 * FormControls — the small in-Panel form vocabulary (3.0 E4). The Planet and
 * Starport passes each needed the same handful of pieces inside a Panel
 * (a numeric field, a full-width button, a chip picker, a label/value line,
 * a dim note) and neither primitive covers them. One copy here, tokens only.
 */

/** A label on the left, a value on the right — the "Population: 120/500" line. */
export const KV: React.FC<{ label: string; value: React.ReactNode; warn?: boolean; style?: StyleProp<ViewStyle> }> = ({ label, value, warn, style }) => (
  <View style={[styles.kv, style]}>
    <Text style={styles.kvLabel}>{label}</Text>
    {typeof value === 'string' || typeof value === 'number' ? <Text style={[styles.kvValue, warn && styles.warn]}>{value}</Text> : value}
  </View>
);

/** Dim explanatory line; `tone` lifts it to a warning or a success. */
export const Note: React.FC<{ children: React.ReactNode; tone?: 'dim' | 'warn' | 'ok' | 'gold' | 'body'; center?: boolean; style?: StyleProp<ViewStyle> }> = ({ children, tone = 'dim', center, style }) => (
  <Text style={[styles.note, tone === 'warn' && styles.warn, tone === 'ok' && styles.ok, tone === 'gold' && styles.gold, tone === 'body' && styles.body, center && styles.center, style]}>
    {children}
  </Text>
);

/** Text input on the Panel surface. */
export const Field: React.FC<TextInputProps & { flex?: boolean }> = ({ flex, style, ...rest }) => (
  <TextInput placeholderTextColor={COLORS.TEXT_PLACEHOLDER} {...rest} style={[styles.field, flex && styles.flex, style]} />
);

/** A numeric field beside an action button — "How many · [Deploy]". */
export const FieldRow: React.FC<{ children: React.ReactNode; style?: StyleProp<ViewStyle> }> = ({ children, style }) => (
  <View style={[styles.fieldRow, style]}>{children}</View>
);

export interface ButtonProps {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  tone?: 'primary' | 'danger' | 'ghost' | 'gold';
  /** Stretch to the Panel width (default) or hug the label. */
  block?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** The one in-Panel button. `busy` swaps the label for a spinner and disables. */
export const Button: React.FC<ButtonProps> = ({ label, onPress, disabled, busy, tone = 'primary', block = true, style, testID }) => {
  const off = disabled || busy;
  const ghost = tone === 'ghost';
  const danger = tone === 'danger';
  const gold = tone === 'gold';
  return (
    <TouchableOpacity
      style={[styles.button, block && styles.block, danger && styles.buttonDanger, ghost && styles.buttonGhost, gold && styles.buttonGold, off && styles.buttonOff, style]}
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: off, busy }}
      testID={testID}
    >
      {busy ? (
        <ActivityIndicator size="small" color={ghost ? COLORS.TEXT_PRIMARY : COLORS.TEXT_ON_PRIMARY} />
      ) : (
        <Text style={[styles.buttonText, ghost && styles.buttonGhostText]}>{label}</Text>
      )}
    </TouchableOpacity>
  );
};

/** A row of selectable chips (commodity, vault item, corpmate). */
export function Chips<T extends string>({ options, value, onChange, style }: { options: ReadonlyArray<{ id: T; label: string; disabled?: boolean }>; value: T | null; onChange: (id: T) => void; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[styles.chips, style]}>
      {options.map((o) => {
        const on = o.id === value;
        return (
          <TouchableOpacity
            key={o.id}
            onPress={() => !o.disabled && onChange(o.id)}
            disabled={o.disabled}
            style={[styles.chip, on && styles.chipOn, o.disabled && styles.buttonOff]}
            accessibilityRole="button"
            accessibilityState={{ selected: on, disabled: !!o.disabled }}
            accessibilityLabel={o.label}
          >
            <Text style={[styles.chipText, on && styles.chipTextOn]}>{o.label}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/** − n + stepper for small bounded quantities (mines, munitions). */
export const Stepper: React.FC<{ value: number; min: number; max: number; onChange: (n: number) => void; onText?: (t: string) => void; caption?: string; disabled?: boolean }> = ({ value, min, max, onChange, onText, caption, disabled }) => (
  <View style={styles.stepper}>
    <TouchableOpacity style={[styles.stepBtn, (disabled || value <= min) && styles.buttonOff]} disabled={disabled || value <= min} onPress={() => onChange(Math.max(min, value - 1))} accessibilityRole="button" accessibilityLabel="Decrease">
      <Text style={styles.stepText}>−</Text>
    </TouchableOpacity>
    <View style={styles.stepMid}>
      {onText ? (
        <TextInput style={styles.stepInput} value={String(value)} onChangeText={onText} keyboardType="number-pad" selectTextOnFocus editable={!disabled} />
      ) : (
        <Text style={styles.stepValue}>{value}</Text>
      )}
      {caption ? <Text style={styles.note}>{caption}</Text> : null}
    </View>
    <TouchableOpacity style={[styles.stepBtn, (disabled || value >= max) && styles.buttonOff]} disabled={disabled || value >= max} onPress={() => onChange(Math.min(max, value + 1))} accessibilityRole="button" accessibilityLabel="Increase">
      <Text style={styles.stepText}>+</Text>
    </TouchableOpacity>
  </View>
);

/** Label + hint on the left, a Switch on the right. */
export const SwitchRow: React.FC<{ label: string; hint?: string; value: boolean; onValueChange: (v: boolean) => void }> = ({ label, hint, value, onValueChange }) => (
  <View style={styles.switchRow}>
    <View style={styles.flex}>
      <Text style={styles.switchLabel}>{label}</Text>
      {hint ? <Text style={styles.note}>{hint}</Text> : null}
    </View>
    <Switch value={value} onValueChange={onValueChange} />
  </View>
);

/** A dim requirement line with a ✓ / ✗ lead. */
export const Requirement: React.FC<{ met: boolean; children: React.ReactNode }> = ({ met, children }) => (
  <Text style={[styles.note, met ? styles.ok : styles.warn]}>
    {met ? '✓' : '✗'} {children}
  </Text>
);

/** Stat grid — "120 → 240 / Holds" cells in a wrapping row. */
export const StatGrid: React.FC<{ cells: Array<{ value: string; label: string }> }> = ({ cells }) => (
  <View style={styles.grid}>
    {cells.map((c) => (
      <View key={c.label} style={styles.gridCell}>
        <Text style={styles.gridValue}>{c.value}</Text>
        <Text style={styles.gridLabel}>{c.label}</Text>
      </View>
    ))}
  </View>
);

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  center: { textAlign: 'center' },
  kv: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 3 },
  kvLabel: { ...TEXT.ROW_DETAIL, lineHeight: 18, flexShrink: 1 },
  kvValue: { ...TEXT.ROW_TITLE, flexShrink: 1, textAlign: 'right' },
  note: { ...TEXT.ROW_DETAIL, marginTop: 4 },
  body: { ...TEXT.BODY },
  warn: { color: COLORS.WARNING },
  ok: { color: COLORS.TEAL },
  gold: { color: COLORS.GOLD },
  field: {
    backgroundColor: COLORS.BACKGROUND,
    color: COLORS.TEXT_PRIMARY,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderRadius: RADIUS.SM,
    paddingHorizontal: SPACING.MD,
    paddingVertical: 8,
    fontSize: 14,
  },
  fieldRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginTop: SPACING.SM },
  button: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: 14, paddingVertical: 9, alignItems: 'center', justifyContent: 'center', marginTop: SPACING.SM },
  block: { alignSelf: 'stretch' },
  buttonDanger: { backgroundColor: COLORS.RED },
  buttonGold: { backgroundColor: COLORS.GOLD },
  buttonGhost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: COLORS.BORDER },
  buttonOff: { opacity: 0.45 },
  buttonText: { ...TEXT.BUTTON, fontSize: 13 },
  buttonGhostText: { color: COLORS.TEXT_PRIMARY },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: SPACING.SM },
  chip: { borderWidth: 1, borderColor: COLORS.BORDER, backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.PILL, paddingHorizontal: 10, paddingVertical: 4 },
  chipOn: { borderColor: COLORS.TEAL, backgroundColor: COLORS.SURFACE_RAISED },
  chipText: { ...TEXT.DIM, fontSize: 12 },
  chipTextOn: { color: COLORS.TEAL },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: SPACING.MD, marginTop: SPACING.MD },
  stepBtn: { width: 40, height: 40, borderRadius: RADIUS.SM, backgroundColor: COLORS.SURFACE_RAISED, alignItems: 'center', justifyContent: 'center' },
  stepText: { color: COLORS.TEXT_PRIMARY, fontSize: 20, fontWeight: '700' },
  stepMid: { flex: 1, alignItems: 'center' },
  stepValue: { color: COLORS.TEXT_PRIMARY, fontSize: 22, fontWeight: '700' },
  stepInput: { color: COLORS.TEXT_PRIMARY, fontSize: 18, fontWeight: '700', textAlign: 'center', minWidth: 60, maxWidth: '100%', backgroundColor: COLORS.BACKGROUND, borderWidth: 1, borderColor: COLORS.BORDER, borderRadius: RADIUS.SM, paddingVertical: 4 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, paddingVertical: 6 },
  switchLabel: { ...TEXT.ROW_TITLE },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginTop: SPACING.SM, gap: SPACING.SM },
  gridCell: { minWidth: '30%', flexGrow: 1, backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.SM, paddingVertical: 6, alignItems: 'center' },
  gridValue: { ...TEXT.ROW_TITLE, color: COLORS.TEAL },
  gridLabel: { ...TEXT.DIM, marginTop: 2 },
});
