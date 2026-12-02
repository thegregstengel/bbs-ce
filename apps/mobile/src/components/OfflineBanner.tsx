import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet } from 'react-native';
import { useNetwork } from '../contexts/NetworkContext';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { COLORS, SPACING } from '../theme';
import { StatusBanner } from './ui';

/**
 * OfflineBanner (3.0 E5) — a pinned StatusBanner that slides in from the top
 * edge when the network drops: danger while offline, attention while the
 * socket reconnects. Same NetworkContext signals and slide as before; the
 * one-off red/orange bar became THE banner primitive.
 */
export const OfflineBanner: React.FC = () => {
  const { isConnected, isReconnecting } = useNetwork();
  const insets = useSafeAreaInsets();
  // Off-screen offset must clear the status-bar padding too (edge-to-edge).
  const hiddenOffset = -(80 + insets.top);
  const slideAnim = useRef(new Animated.Value(hiddenOffset)).current;
  const visible = !isConnected || isReconnecting;

  useEffect(() => {
    Animated.timing(slideAnim, {
      toValue: visible ? 0 : hiddenOffset,
      duration: 250,
      useNativeDriver: true,
    }).start();
  }, [visible, hiddenOffset]);

  return (
    <Animated.View
      style={[
        styles.banner,
        { transform: [{ translateY: slideAnim }], paddingTop: insets.top + SPACING.XS, paddingLeft: SPACING.LG + insets.left, paddingRight: SPACING.LG + insets.right },
      ]}
      pointerEvents="none"
    >
      <StatusBanner
        accent={isReconnecting ? 'attention' : 'danger'}
        emoji={isReconnecting ? '🟡' : '🔴'}
        title={isReconnecting ? 'Reconnecting…' : 'No internet connection'}
        detail={isReconnecting ? undefined : 'Actions will fail until the connection returns.'}
        style={styles.inner}
      />
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 9999,
  },
  // Opaque over whatever is underneath — the tint alone would read as mush.
  inner: { backgroundColor: COLORS.SURFACE_DEEP, marginBottom: 0 },
});
