import React from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';

/**
 * GalaxyComposer (3.0 E5, registry key `comms.composer`, pinned) — the free
 * Galaxy post bar (comms-hub v0.3 §3). Always VISIBLE when the season runs
 * posts, never silently absent: a captain who can't post yet sees the
 * server's own reason as the placeholder. `rules` is the SERVER's answer to
 * "may I post"; the composer re-derives nothing.
 */
export interface PostRules {
  enabled: boolean;
  minLevel: number;
  maxLength: number;
  canPost: boolean;
  blockedReason: string | null;
}

export interface GalaxyComposerProps {
  rules: PostRules | null;
  body: string;
  onChangeBody: (text: string) => void;
  posting: boolean;
  onSubmit: () => void;
}

export const GalaxyComposer: React.FC<GalaxyComposerProps> = ({ rules, body, onChangeBody, posting, onSubmit }) => {
  if (!rules?.enabled) return null;
  const disabled = !rules.canPost || posting || !body.trim();
  return (
    <View style={styles.bar}>
      <TextInput
        style={styles.input}
        value={body}
        onChangeText={onChangeBody}
        placeholder={rules.blockedReason ?? 'Post to the galaxy… @captain or @corp to mention'}
        placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
        maxLength={rules.maxLength}
        editable={rules.canPost && !posting}
        accessibilityLabel="Galaxy post"
        onSubmitEditing={onSubmit}
        returnKeyType="send"
      />
      <TouchableOpacity
        style={[styles.send, disabled && styles.sendDisabled]}
        disabled={disabled}
        onPress={onSubmit}
        accessibilityRole="button"
        accessibilityLabel="Post"
      >
        <Text style={styles.sendText}>{posting ? '…' : 'Post'}</Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginHorizontal: SPACING.LG, marginBottom: 10 },
  input: {
    flex: 1,
    backgroundColor: COLORS.SURFACE_DEEP,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    color: COLORS.TEXT_PRIMARY,
    paddingHorizontal: SPACING.MD,
    paddingVertical: SPACING.SM,
    fontSize: 14,
  },
  send: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: 14, paddingVertical: 9, minHeight: 38, justifyContent: 'center' },
  sendDisabled: { opacity: 0.4 },
  sendText: { ...TEXT.BUTTON },
});
