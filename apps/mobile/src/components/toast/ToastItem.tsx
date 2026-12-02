import React, { useEffect, useRef } from 'react';
import {
  Animated,
  Dimensions,
  PanResponder,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ACCENT, COLORS, RADIUS, SPACING, TYPOGRAPHY } from '../../theme';
import type { ToastConfig, ToastType } from './toast-types';

/**
 * Toast accent → MEANING (3.0 D2): a success is information that went well,
 * an error is danger, a warning needs the captain, an info line is neutral
 * federation-blue, and a world event wears the legend purple.
 */
const TOAST_COLORS: Record<ToastType, string> = {
  success: ACCENT.info,
  error: ACCENT.danger,
  warning: ACCENT.attention,
  info: ACCENT.federation,
  event: ACCENT.legend,
};

const SWIPE_UP_THRESHOLD = 40;
const SWIPE_HORIZONTAL_THRESHOLD = 80;

interface ToastItemProps {
  toast: ToastConfig;
  index: number;
  onDismiss: (id: string) => void;
}

export const ToastItem: React.FC<ToastItemProps> = ({ toast, index, onDismiss }) => {
  // The toast Modal is edge-to-edge on Android: keep clear of a landscape
  // cutout / side nav bar. The 20%-of-window top already clears the status bar.
  const insets = useSafeAreaInsets();
  const slideAnim = useRef(new Animated.Value(-100)).current;
  const opacityAnim = useRef(new Animated.Value(0)).current;
  const panX = useRef(new Animated.Value(0)).current;
  const panY = useRef(new Animated.Value(0)).current;
  const isDismissing = useRef(false);

  const dismissToast = (direction: 'up' | 'left' | 'right' | 'tap' = 'tap') => {
    if (isDismissing.current) return;
    isDismissing.current = true;

    const animations: Animated.CompositeAnimation[] = [
      Animated.timing(opacityAnim, {
        toValue: 0,
        duration: 200,
        useNativeDriver: true,
      }),
    ];

    if (direction === 'up') {
      animations.push(
        Animated.timing(panY, { toValue: -200, duration: 200, useNativeDriver: true }),
      );
    } else if (direction === 'left') {
      animations.push(
        Animated.timing(panX, { toValue: -400, duration: 200, useNativeDriver: true }),
      );
    } else if (direction === 'right') {
      animations.push(
        Animated.timing(panX, { toValue: 400, duration: 200, useNativeDriver: true }),
      );
    }

    Animated.parallel(animations).start(() => onDismiss(toast.id));
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_, gesture) =>
        Math.abs(gesture.dx) > 10 || Math.abs(gesture.dy) > 10,
      onPanResponderMove: (_, gesture) => {
        panX.setValue(gesture.dx);
        if (gesture.dy < 0) {
          panY.setValue(gesture.dy);
        }
      },
      onPanResponderRelease: (_, gesture) => {
        const { dx, dy } = gesture;
        if (dy < -SWIPE_UP_THRESHOLD) {
          dismissToast('up');
        } else if (dx < -SWIPE_HORIZONTAL_THRESHOLD) {
          dismissToast('left');
        } else if (dx > SWIPE_HORIZONTAL_THRESHOLD) {
          dismissToast('right');
        } else {
          Animated.parallel([
            Animated.spring(panX, { toValue: 0, useNativeDriver: true }),
            Animated.spring(panY, { toValue: 0, useNativeDriver: true }),
          ]).start();
        }
      },
    })
  ).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(slideAnim, {
        toValue: 0,
        duration: 250,
        useNativeDriver: true,
      }),
      Animated.timing(opacityAnim, {
        toValue: 1,
        duration: 250,
        useNativeDriver: true,
      }),
    ]).start();
  }, []);

  const borderColor = TOAST_COLORS[toast.type];

  return (
    <Animated.View
      {...panResponder.panHandlers}
      style={[
        styles.container,
        {
          borderLeftColor: borderColor,
          transform: [
            { translateX: panX },
            { translateY: Animated.add(slideAnim, panY) },
          ],
          opacity: opacityAnim,
          top: Dimensions.get('window').height * 0.2 + index * 80,
          left: SPACING.MD + insets.left,
          right: SPACING.MD + insets.right,
        },
      ]}
    >
      <TouchableOpacity
        activeOpacity={0.8}
        onPress={() => dismissToast('tap')}
      >
        <View style={styles.content}>
          <View style={styles.headerRow}>
            <Text style={[styles.title, toast.persistent && styles.titleWithClose]} numberOfLines={1}>
              {toast.title}
            </Text>
            {toast.persistent && (
              <TouchableOpacity
                onPress={() => dismissToast('tap')}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Ionicons name="close" size={18} color={COLORS.TEXT_SECONDARY} />
              </TouchableOpacity>
            )}
          </View>
          {toast.message ? (
            <Text style={styles.message} numberOfLines={3}>{toast.message}</Text>
          ) : null}
          {toast.action ? (
            <TouchableOpacity
              style={[styles.actionButton, { borderColor }]}
              onPress={() => {
                toast.action!.onPress();
                dismissToast('tap');
              }}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            >
              <Text style={[styles.actionLabel, { color: borderColor }]}>{toast.action.label}</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </TouchableOpacity>
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    left: SPACING.MD,
    right: SPACING.MD,
    backgroundColor: COLORS.SURFACE_DEEP,
    borderRadius: RADIUS.MD,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderLeftWidth: 3,
    shadowColor: COLORS.BACKGROUND,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 8,
  },
  content: {
    padding: SPACING.MD,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    color: COLORS.TEXT_PRIMARY,
    ...TYPOGRAPHY.BODY_BOLD,
    flex: 1,
  },
  titleWithClose: {
    marginRight: SPACING.SM,
  },
  message: {
    color: COLORS.TEXT_SECONDARY,
    ...TYPOGRAPHY.BODY_SMALL,
    marginTop: SPACING.XS,
  },
  actionButton: {
    alignSelf: 'flex-start',
    marginTop: SPACING.SM,
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
  },
  actionLabel: {
    ...TYPOGRAPHY.BODY_BOLD,
  },
});
