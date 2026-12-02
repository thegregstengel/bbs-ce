import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';
import { SkeletonLoader } from '../SkeletonLoader';

/** LoadingState — n skeleton Panels while a tab or page loads (3.0 E1). */
export const LoadingState: React.FC<{ panels?: number; testID?: string }> = ({ panels = 3, testID }) => (
  <View testID={testID}>
    {Array.from({ length: panels }).map((_, i) => (
      <View key={i} style={styles.skeleton}>
        <SkeletonLoader width="55%" height={14} borderRadius={4} />
        <SkeletonLoader width="90%" height={10} borderRadius={4} style={styles.gap} />
        <SkeletonLoader width="70%" height={10} borderRadius={4} style={styles.gap} />
      </View>
    ))}
  </View>
);

/** ErrorState — the message and ONE retry (3.0 E1). */
export const ErrorState: React.FC<{ message: string; onRetry?: () => void; retryLabel?: string; testID?: string }> = ({
  message,
  onRetry,
  retryLabel = 'Retry',
  testID,
}) => (
  <View style={styles.error} testID={testID}>
    <Text style={styles.errorText}>⚠️ {message}</Text>
    {onRetry ? (
      <TouchableOpacity style={styles.retry} onPress={onRetry} accessibilityRole="button" accessibilityLabel={retryLabel}>
        <Text style={styles.retryText}>{retryLabel}</Text>
      </TouchableOpacity>
    ) : null}
  </View>
);

/** EmptyState — a dim line inside a Panel when a list has nothing to show. */
export const EmptyState: React.FC<{ text: string }> = ({ text }) => <Text style={styles.empty}>{text}</Text>;

const styles = StyleSheet.create({
  skeleton: { ...SURFACE.panel, marginBottom: SPACING.MD, borderLeftWidth: 3, borderLeftColor: COLORS.BORDER },
  gap: { marginTop: 8 },
  error: { ...SURFACE.panel, borderLeftWidth: 3, borderLeftColor: COLORS.RED, marginBottom: SPACING.MD, alignItems: 'flex-start' },
  errorText: { ...TEXT.BODY, color: COLORS.RED },
  retry: { marginTop: SPACING.SM, backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: 14, paddingVertical: 7 },
  retryText: { ...TEXT.BUTTON, fontSize: 13 },
  empty: { ...TEXT.ROW_DETAIL, fontStyle: 'italic', paddingVertical: 4 },
});
