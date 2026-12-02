import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SeasonBrowser } from '../components/season/SeasonBrowser';
import { useAuth } from '../contexts/AuthContext';
import { useSetupPhase } from '../hooks/useSetupPhase';
import { LocalSetupPendingScreen } from './LocalAccountScreens';

interface JoinSeasonScreenProps {
  /** Fired after a successful join so the app can refresh contexts and drop into the game. */
  onSeasonJoined: (seasonId: string) => void;
}

/**
 * First-run join surface: shown full-screen (instead of the tab shell) when
 * an authenticated player has no season enrollment — without it a fresh
 * account lands in an empty app with no way in. The SeasonBrowser opens
 * immediately; closing it leaves this backdrop with a re-open button.
 */
export const JoinSeasonScreen: React.FC<JoinSeasonScreenProps> = ({ onSeasonJoined }) => {
  const { signOut } = useAuth();
  const [browserVisible, setBrowserVisible] = useState(true);
  // A self-hosted BBS with no season yet, or with its first galaxy still
  // being built: "Choose Your Galaxy — No seasons available" would be the
  // wrong thing to say. Always null on the hosted game and on Android (no
  // request is made there), so this screen is exactly what it was.
  const setupPhase = useSetupPhase();
  if (setupPhase) {
    return <LocalSetupPendingScreen phase={setupPhase} onSignOut={() => { signOut().catch(() => {}); }} />;
  }

  return (
    <SafeAreaView style={styles.container}>

      <View style={styles.content}>
        <Text style={styles.kicker}>WELCOME, CAPTAIN</Text>
        <Text style={styles.title}>Choose Your Galaxy</Text>
        <Text style={styles.subtitle}>
          Every smuggler starts somewhere. Join a season to launch your ship and start trading.
        </Text>

        <TouchableOpacity
          style={styles.browseButton}
          onPress={() => setBrowserVisible(true)}
          accessibilityRole="button"
          accessibilityLabel="Browse available seasons"
        >
          <Text style={styles.browseButtonText}>Browse Seasons</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.signOutButton}
          onPress={() => { signOut().catch(() => {}); }}
          accessibilityRole="button"
          accessibilityLabel="Sign out"
        >
          <Text style={styles.signOutText}>Sign Out</Text>
        </TouchableOpacity>
      </View>

      <SeasonBrowser
        visible={browserVisible}
        onClose={() => setBrowserVisible(false)}
        onSeasonJoined={onSeasonJoined}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0a192f',
  },
  content: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
  },
  kicker: {
    color: '#64ffda',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 3,
    marginBottom: 12,
  },
  title: {
    color: '#fff',
    fontSize: 28,
    fontWeight: 'bold',
    textAlign: 'center',
    marginBottom: 12,
  },
  subtitle: {
    color: 'rgba(255, 255, 255, 0.7)',
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
    marginBottom: 32,
  },
  browseButton: {
    backgroundColor: '#64ffda',
    borderRadius: 8,
    paddingVertical: 14,
    paddingHorizontal: 48,
    alignItems: 'center',
  },
  browseButtonText: {
    color: '#0a192f',
    fontSize: 16,
    fontWeight: '700',
  },
  signOutButton: {
    marginTop: 24,
    padding: 8,
  },
  signOutText: {
    color: 'rgba(255, 255, 255, 0.4)',
    fontSize: 14,
  },
});
