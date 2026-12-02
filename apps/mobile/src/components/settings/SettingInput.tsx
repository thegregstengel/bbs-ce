import React from 'react';
import { StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';

/**
 * SettingInput (3.0 E5) — a labelled text field inside a Settings Panel
 * (captain name, feedback). Title + dim subtitle over the field; the
 * read-only state dims the text. Shared by ProfilePanel and FeedbackPanel so
 * there is ONE input look on the tab.
 */
export interface SettingInputProps extends Omit<TextInputProps, 'style'> {
  title?: string;
  subtitle?: string;
  multiline?: boolean;
}

export const SettingInput: React.FC<SettingInputProps> = ({ title, subtitle, multiline, editable = true, ...rest }) => (
  <View style={styles.wrap}>
    {title ? <Text style={styles.title}>{title}</Text> : null}
    {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
    <TextInput
      style={[styles.input, multiline && styles.multiline, editable === false && styles.readOnly]}
      placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
      editable={editable}
      multiline={multiline}
      {...rest}
    />
  </View>
);

const styles = StyleSheet.create({
  wrap: { paddingVertical: 6 },
  title: { ...TEXT.ROW_TITLE },
  subtitle: { ...TEXT.ROW_DETAIL, marginTop: 2, marginBottom: 6 },
  input: {
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    paddingHorizontal: SPACING.MD,
    paddingVertical: SPACING.SM,
    color: COLORS.TEXT_PRIMARY,
    fontSize: 14,
    marginTop: 4,
  },
  multiline: { minHeight: 100, textAlignVertical: 'top', paddingTop: SPACING.MD },
  readOnly: { color: COLORS.TEXT_SECONDARY, backgroundColor: COLORS.SURFACE_DEEP },
});
