import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Dimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Constants from 'expo-constants';
import { CreditsModal } from '../components/help/CreditsModal';

interface WelcomeScreenProps {
  onSignIn: () => void;
  onSignUp: () => void;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({ onSignIn, onSignUp }) => {
  const screenHeight = Dimensions.get('window').height;
  const appVersion = Constants.expoConfig?.version ?? '2.0.0';
  // The Trade Wars mark is named in the tagline below; the asterisk is its
  // pointer to the attribution, which lives in Credits.
  const [creditsVisible, setCreditsVisible] = useState(false);

  return (
    <SafeAreaView style={styles.container}>
      {/* Hero Section */}
      <View style={[styles.heroSection, { minHeight: screenHeight * 0.6 }]}>
        <View style={styles.logoContainer}>
          <Text style={styles.gameTitle}>BIG BANG SMUGGLERS</Text>
          <Text style={styles.subtitle}>Trade • Fight • Explore</Text>
        </View>
        
        <View style={styles.taglineContainer}>
          <Text style={styles.tagline}>
            Command your ship across a vast galaxy of 20,000 sectors
          </Text>
          <Text style={styles.description}>
            Build trade routes, engage in tactical combat, and rise through the ranks
            in this modern reimagining of the classic{' '}
            <Text
              style={styles.descriptionLink}
              onPress={() => setCreditsVisible(true)}
              accessibilityRole="link"
              accessibilityLabel="Trade Wars 2002 — read the attribution in Credits"
            >
              Trade Wars 2002*
            </Text>
          </Text>
        </View>
      </View>

      {/* Action Section */}
      <View style={styles.actionSection}>
        <TouchableOpacity
          style={styles.primaryButton}
          onPress={onSignUp}
          accessibilityRole="button"
          accessibilityLabel="Create new account"
        >
          <Text style={styles.primaryButtonText}>Start Your Journey</Text>
        </TouchableOpacity>
        
        <TouchableOpacity
          style={styles.secondaryButton}
          onPress={onSignIn}
          accessibilityRole="button"
          accessibilityLabel="Sign in to existing account"
        >
          <Text style={styles.secondaryButtonText}>Sign In</Text>
        </TouchableOpacity>
        
        <View style={styles.versionInfo}>
          <Text style={styles.versionText}>v{appVersion}</Text>
          <TouchableOpacity
            onPress={() => setCreditsVisible(true)}
            accessibilityRole="button"
            accessibilityLabel="Credits and attribution"
            hitSlop={{ top: 10, bottom: 10, left: 16, right: 16 }}
          >
            <Text style={styles.creditsLink}>Credits & Attribution</Text>
          </TouchableOpacity>
        </View>
      </View>

      <CreditsModal visible={creditsVisible} onClose={() => setCreditsVisible(false)} />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0a192f',
  },
  heroSection: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingTop: 60,
  },
  logoContainer: {
    alignItems: 'center',
    marginBottom: 48,
  },
  gameTitle: {
    color: '#64ffda',
    fontSize: 36,
    fontWeight: '700',
    letterSpacing: 2,
    textAlign: 'center',
    marginBottom: 8,
    textShadowColor: 'rgba(100, 255, 218, 0.3)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
  subtitle: {
    color: '#8892b0',
    fontSize: 16,
    fontWeight: '500',
    letterSpacing: 4,
    textAlign: 'center',
    textTransform: 'uppercase',
  },
  taglineContainer: {
    alignItems: 'center',
    maxWidth: 320,
  },
  tagline: {
    color: '#ccd6f6',
    fontSize: 20,
    fontWeight: '600',
    textAlign: 'center',
    lineHeight: 28,
    marginBottom: 16,
  },
  description: {
    color: '#8892b0',
    fontSize: 16,
    textAlign: 'center',
    lineHeight: 24,
    paddingHorizontal: 16,
  },
  descriptionLink: {
    color: '#64ffda',
    textDecorationLine: 'underline',
  },
  actionSection: {
    paddingHorizontal: 24,
    paddingBottom: 40,
    gap: 16,
  },
  primaryButton: {
    backgroundColor: '#64ffda',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    alignItems: 'center',
    shadowColor: '#64ffda',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 8,
  },
  primaryButtonText: {
    color: '#0a192f',
    fontSize: 18,
    fontWeight: '700',
  },
  secondaryButton: {
    backgroundColor: 'transparent',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    alignItems: 'center',
    borderWidth: 2,
    borderColor: '#64ffda',
  },
  secondaryButtonText: {
    color: '#64ffda',
    fontSize: 18,
    fontWeight: '600',
  },
  versionInfo: {
    alignItems: 'center',
    marginTop: 24,
  },
  versionText: {
    color: '#6a6a7e',
    fontSize: 12,
    fontWeight: '500',
  },
  creditsLink: {
    color: '#8892b0',
    fontSize: 12,
    fontWeight: '500',
    marginTop: 8,
    textDecorationLine: 'underline',
  },
});
