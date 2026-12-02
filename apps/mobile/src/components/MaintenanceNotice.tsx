import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { COLORS, RADIUS, SPACING, TEXT } from '../theme';

interface MaintenanceNoticeProps {
  /** The operator's own sentence, straight off `player.me` → `platform`. */
  message: string;
  /** Re-checks `player.me`; the wall lifts the moment the config flips back. */
  onRetry?: () => void;
  retrying?: boolean;
}

/**
 * Blocking maintenance screen (gap inventory #16). This is the whole point of
 * the feature: during a bad deploy or a migration window the player sees a
 * sentence somebody wrote, not a raw tRPC error — and not the silent void of
 * a service scaled to zero, which was v2's only lever until now.
 *
 * Deliberately NOT a toast and NOT dismissible: it replaces the app, so no
 * screen underneath can fire a call that is guaranteed to fail.
 * (3.0 E5: tokens only.)
 */
export const MaintenanceNotice: React.FC<MaintenanceNoticeProps> = ({ message, onRetry, retrying }) => (
  <SafeAreaView style={styles.container}>
    <View style={styles.content}>
      <Text style={styles.icon}>{'\u{1F6E0}'}</Text>
      <Text style={styles.title}>Down for Maintenance</Text>
      <Text style={styles.message}>{message}</Text>
      {onRetry && (
        <TouchableOpacity style={styles.button} onPress={onRetry} activeOpacity={0.8} disabled={retrying} accessibilityRole="button" accessibilityLabel="Check Again">
          <Text style={styles.buttonText}>{retrying ? 'Checking…' : 'Check Again'}</Text>
        </TouchableOpacity>
      )}
    </View>
  </SafeAreaView>
);

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.BACKGROUND,
    justifyContent: 'center',
    alignItems: 'center',
  },
  content: {
    alignItems: 'center',
    paddingHorizontal: SPACING.XXL,
    maxWidth: 400,
  },
  icon: {
    fontSize: 64,
    marginBottom: SPACING.XL,
  },
  title: {
    color: COLORS.TEAL,
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: 1,
    textAlign: 'center',
    marginBottom: SPACING.LG,
  },
  message: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: 16,
    textAlign: 'center',
    lineHeight: 24,
    marginBottom: SPACING.XXL,
  },
  button: {
    backgroundColor: COLORS.TEAL,
    paddingHorizontal: SPACING.XXL,
    paddingVertical: 14,
    borderRadius: RADIUS.SM,
    minWidth: 200,
    alignItems: 'center',
  },
  buttonText: {
    ...TEXT.BUTTON,
    fontSize: 16,
    letterSpacing: 0.5,
  },
});
