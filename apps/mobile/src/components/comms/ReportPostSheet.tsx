import React from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { BottomSheet } from '../ui';
import type { ReportTarget } from './GalaxyFeedItem';

/**
 * ReportPostSheet (3.0 E5) — "⚑ Report post" on THE BottomSheet. Same
 * moderation queue as corp chat; the reason goes to the server verbatim.
 */
export interface ReportPostSheetProps {
  target: ReportTarget | null;
  reason: string;
  onChangeReason: (text: string) => void;
  reporting: boolean;
  onSubmit: () => void;
  onClose: () => void;
}

export const ReportPostSheet: React.FC<ReportPostSheetProps> = ({ target, reason, onChangeReason, reporting, onSubmit, onClose }) => (
  <BottomSheet
    visible={!!target}
    onClose={onClose}
    title="Report post"
    emoji="⚑"
    subtitle={`${target?.author?.displayName ? `${target.author.displayName}: ` : ''}“${target?.message ?? ''}”`}
    maxHeightFraction={0.7}
    footer={
      <View style={styles.actions}>
        <TouchableOpacity style={styles.cancel} onPress={onClose} disabled={reporting} accessibilityRole="button" accessibilityLabel="Cancel">
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.file, (reporting || !reason.trim()) && styles.fileDisabled]}
          disabled={reporting || !reason.trim()}
          onPress={onSubmit}
          accessibilityRole="button"
          accessibilityLabel="File report"
        >
          <Text style={styles.fileText}>{reporting ? 'Filing…' : 'File report'}</Text>
        </TouchableOpacity>
      </View>
    }
  >
    <TextInput
      style={styles.input}
      multiline
      maxLength={500}
      placeholder="Why should a moderator look at this?"
      placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
      value={reason}
      onChangeText={onChangeReason}
      editable={!reporting}
      accessibilityLabel="Report reason"
    />
  </BottomSheet>
);

const styles = StyleSheet.create({
  input: {
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.MD,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    padding: SPACING.MD,
    color: COLORS.TEXT_PRIMARY,
    fontSize: 15,
    minHeight: 90,
    textAlignVertical: 'top',
  },
  actions: { flexDirection: 'row', gap: SPACING.MD },
  cancel: { flex: 1, borderRadius: RADIUS.MD, paddingVertical: SPACING.MD, alignItems: 'center', borderWidth: 1, borderColor: COLORS.BORDER },
  cancelText: { ...TEXT.ROW_TITLE, color: COLORS.TEXT_SECONDARY, fontSize: 15 },
  file: { flex: 1, backgroundColor: COLORS.RED, borderRadius: RADIUS.MD, paddingVertical: SPACING.MD, alignItems: 'center' },
  fileDisabled: { opacity: 0.4 },
  fileText: { ...TEXT.BUTTON, fontSize: 15 },
});
