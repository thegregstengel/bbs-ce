import React, { useEffect, useRef } from 'react';
import { View, Text, StyleSheet, Animated } from 'react-native';
import { COLORS, SPACING, TEXT, withAlpha } from '../theme';

/** The boot screen — pulse + sweep (3.0 E5: tokens only). */
export const LoadingScreen: React.FC = () => {
  const pulseAnim = useRef(new Animated.Value(0.3)).current;
  const fadeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    // Fade in animation
    Animated.timing(fadeAnim, {
      toValue: 1,
      duration: 500,
      useNativeDriver: true,
    }).start();

    // Pulse animation for the logo
    const pulseAnimation = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, {
          toValue: 1,
          duration: 1000,
          useNativeDriver: true,
        }),
        Animated.timing(pulseAnim, {
          toValue: 0.3,
          duration: 1000,
          useNativeDriver: true,
        }),
      ])
    );
    pulseAnimation.start();

    return () => pulseAnimation.stop();
  }, [pulseAnim, fadeAnim]);

  return (
    <Animated.View style={[styles.container, { opacity: fadeAnim }]}>
      <View style={styles.content}>
        <Animated.View style={[styles.logoContainer, { opacity: pulseAnim }]}>
          <Text style={styles.logo}>🚀</Text>
          <Text style={styles.title}>BIG BANG SMUGGLERS</Text>
        </Animated.View>

        <View style={styles.loadingContainer}>
          <Text style={styles.loadingText}>Initializing starship systems...</Text>
          <View style={styles.progressBar}>
            <Animated.View
              style={[
                styles.progressFill,
                {
                  transform: [{
                    translateX: pulseAnim.interpolate({
                      inputRange: [0, 1],
                      outputRange: [-200, 200],
                    })
                  }]
                }
              ]}
            />
          </View>
        </View>
      </View>
    </Animated.View>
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
    paddingHorizontal: SPACING.XL,
  },
  logoContainer: {
    alignItems: 'center',
    marginBottom: 80,
  },
  logo: {
    fontSize: 64,
    marginBottom: SPACING.LG,
  },
  title: {
    color: COLORS.TEAL,
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: 2,
    textAlign: 'center',
    textShadowColor: withAlpha(COLORS.TEAL, 0.3),
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
  loadingContainer: {
    alignItems: 'center',
    width: '100%',
  },
  loadingText: {
    ...TEXT.ROW_DETAIL,
    fontSize: 16,
    marginBottom: SPACING.XL,
    textAlign: 'center',
  },
  progressBar: {
    width: 200,
    height: 4,
    backgroundColor: COLORS.SURFACE,
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressFill: {
    width: 60,
    height: '100%',
    backgroundColor: COLORS.TEAL,
    borderRadius: 2,
    shadowColor: COLORS.TEAL,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.8,
    shadowRadius: 4,
  },
});
