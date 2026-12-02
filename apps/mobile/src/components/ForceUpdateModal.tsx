import React from 'react';
import { View, Text, StyleSheet, Linking, TouchableOpacity, Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { storeUrl } from '../constants/stores';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT, withAlpha } from '../theme';

interface ForceUpdateModalProps {
  currentVersion: string;
  minVersion: string;
  /** Optional operator line from the `client_gate` config ('' = show nothing). */
  message?: string;
}


/**
 * ForceUpdateModal - Non-dismissible blocking screen shown when the app version
 * is below the minimum required version. Directs the player to the app store.
 * (3.0 E5: tokens only — the behaviour and copy are unchanged.)
 */
export const ForceUpdateModal: React.FC<ForceUpdateModalProps> = ({ currentVersion, minVersion, message }) => {
  const handleUpdate = () => {
    Linking.openURL(storeUrl()).catch((err) => {
      console.error('Failed to open store URL:', err);
    });
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <Text style={styles.icon}>{"⚠️"}</Text>
        <Text style={styles.title}>Update Required</Text>
        <Text style={styles.message}>
          A new version of Big Bang Smugglers is available. Please update to continue playing.
        </Text>

        {!!message && <Text style={styles.message}>{message}</Text>}

        <View style={styles.versionInfo}>
          <Text style={styles.versionLabel}>Your version: <Text style={styles.versionValue}>{currentVersion}</Text></Text>
          <Text style={styles.versionLabel}>Required version: <Text style={styles.versionValueRequired}>{minVersion}</Text></Text>
        </View>

        {Platform.OS !== 'web' && (
          <TouchableOpacity style={styles.updateButton} onPress={handleUpdate} activeOpacity={0.8} accessibilityRole="button" accessibilityLabel="Update Now">
            <Text style={styles.updateButtonText}>Update Now</Text>
          </TouchableOpacity>
        )}

        {Platform.OS === 'web' && (
          <Text style={styles.webMessage}>
            Please refresh your browser to get the latest version.
          </Text>
        )}
      </View>
    </SafeAreaView>
  );
};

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
    fontSize: 28,
    fontWeight: '700',
    letterSpacing: 1,
    textAlign: 'center',
    marginBottom: SPACING.LG,
    textShadowColor: withAlpha(COLORS.TEAL, 0.3),
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
  message: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: 16,
    textAlign: 'center',
    lineHeight: 24,
    marginBottom: SPACING.XXL,
  },
  versionInfo: {
    ...SURFACE.panel,
    padding: SPACING.LG,
    width: '100%',
    marginBottom: SPACING.XXL,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.GOLD,
  },
  versionLabel: {
    ...TEXT.ROW_DETAIL,
    fontSize: 14,
    marginBottom: SPACING.SM,
  },
  versionValue: {
    color: COLORS.TEXT_PRIMARY,
    fontWeight: '600',
  },
  versionValueRequired: {
    color: COLORS.TEAL,
    fontWeight: '600',
  },
  updateButton: {
    backgroundColor: COLORS.TEAL,
    paddingHorizontal: SPACING.XXL,
    paddingVertical: 14,
    borderRadius: RADIUS.SM,
    minWidth: 200,
    alignItems: 'center',
  },
  updateButtonText: {
    ...TEXT.BUTTON,
    fontSize: 16,
    letterSpacing: 0.5,
  },
  webMessage: {
    ...TEXT.ROW_DETAIL,
    fontSize: 14,
    textAlign: 'center',
    fontStyle: 'italic',
  },
});
