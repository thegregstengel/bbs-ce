import React, { useEffect, useRef } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Image,
  ImageSourcePropType,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { CutsceneAnimation } from '../constants/cutscenes';

const FADE_IN_MS = 250;
const FADE_OUT_MS = 300;
/** Motion keeps drifting a bit past the floor so latency-extended scenes never freeze */
const MOTION_OVERRUN_MS = 2500;

interface CutsceneOverlayProps {
  image: ImageSourcePropType;
  caption?: string;
  animation: CutsceneAnimation;
  /** Hint for how long the zoom/pan motion should take (scene may dismiss earlier) */
  durationHintMs: number;
  /** Flip to true to fade out; `onDismissed` fires when the fade completes */
  dismissing: boolean;
  /** Small spinner next to the caption while a masked call is still pending */
  showSpinner: boolean;
  onTap: () => void;
  onDismissed: () => void;
}

/**
 * Full-screen cut-scene overlay: pixel-art ImageBackground with a fade-in,
 * an optional slow zoom (1.0 → 1.08) or horizontal pan, and one caption line.
 * Built on the built-in Animated API only — no new dependencies.
 * Orchestrated by CutsceneContext; do not mount directly from screens.
 */
export const CutsceneOverlay: React.FC<CutsceneOverlayProps> = ({
  image,
  caption,
  animation,
  durationHintMs,
  dismissing,
  showSpinner,
  onTap,
  onDismissed,
}) => {
  const opacity = useRef(new Animated.Value(0)).current;
  const motion = useRef(new Animated.Value(0)).current;
  const dismissedFired = useRef(false);

  // Fade in + start the slow motion drift on mount
  useEffect(() => {
    Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: FADE_IN_MS,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.timing(motion, {
        toValue: 1,
        duration: durationHintMs + MOTION_OVERRUN_MS,
        easing: Easing.inOut(Easing.quad),
        useNativeDriver: true,
      }),
    ]).start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fade out when the context asks us to dismiss
  useEffect(() => {
    if (!dismissing || dismissedFired.current) return;
    dismissedFired.current = true;
    Animated.timing(opacity, {
      toValue: 0,
      duration: FADE_OUT_MS,
      easing: Easing.in(Easing.quad),
      useNativeDriver: true,
    }).start(() => onDismissed());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dismissing]);

  const motionStyle =
    animation === 'zoom'
      ? {
          transform: [
            { scale: motion.interpolate({ inputRange: [0, 1], outputRange: [1.0, 1.08] }) },
          ],
        }
      : animation === 'pan-horizontal'
      ? {
          transform: [
            { translateX: motion.interpolate({ inputRange: [0, 1], outputRange: [0, -24] }) },
            { scale: 1.06 }, // slight over-scan so the pan never exposes an edge
          ],
        }
      : undefined;

  return (
    <Animated.View style={[styles.container, { opacity }]}>
      <Pressable style={styles.pressable} onPress={onTap}>
        <Animated.View style={[styles.imageWrap, motionStyle]}>
          <Image source={image} style={styles.image} resizeMode="cover" />
        </Animated.View>
        {!!caption && (
          <View style={styles.captionRow}>
            <Text style={styles.captionText}>{caption}</Text>
            {showSpinner && (
              <ActivityIndicator size="small" color="#64ffda" style={styles.captionSpinner} />
            )}
          </View>
        )}
      </Pressable>
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  container: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#0a192f',
    overflow: 'hidden',
    zIndex: 1000,
    elevation: 1000,
  },
  pressable: {
    flex: 1,
  },
  imageWrap: {
    ...StyleSheet.absoluteFillObject,
  },
  image: {
    // Explicit full-bleed box (not flex:1) so react-native-web gives the
    // underlying <img> a definite size and object-fit:cover actually fills the
    // viewport. With flex:1 the web img rendered near intrinsic res (1024×1536)
    // anchored top-left, showing only a corner (issue #870).
    ...StyleSheet.absoluteFillObject,
    width: '100%',
    height: '100%',
  },
  captionRow: {
    position: 'absolute',
    bottom: 96,
    left: 24,
    right: 24,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
  },
  captionText: {
    color: '#64ffda',
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 1.5,
    textAlign: 'center',
    textShadowColor: 'rgba(10, 25, 47, 0.9)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 6,
    backgroundColor: 'rgba(10, 25, 47, 0.65)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    overflow: 'hidden',
  },
  captionSpinner: {
    marginLeft: 10,
  },
});
