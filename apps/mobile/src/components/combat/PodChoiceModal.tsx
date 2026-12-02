import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { combatChoosePodDestination } from '../../../services/actions';
import { BoundedModalCard } from '../BoundedModalCard';

interface PodChoiceModalProps {
  visible: boolean;
  /** The pending starbase destination (playerState.podChoice). */
  podChoice: { planetId: string; planetName: string; sectorNumber: number } | null;
  /** Called after a successful choice so the screen can reload. */
  onResolved: () => void;
}

/**
 * Escape-pod destination choice (hull spec §6). Raised whenever the player's
 * podChoice is pending: their ship was destroyed and they own a starbase with
 * ships in the garage. Instant travel — Sector 0 or the starbase's sector;
 * the first stored ship activates on arrival (or a free SS Starter at
 * Sector 0 if the garage emptied). BBS2 (pg) seasons only.
 *
 * Not dismissable: a forced choice — the two destinations are the only way out.
 */
export const PodChoiceModal: React.FC<PodChoiceModalProps> = ({ visible, podChoice, onResolved }) => {
  const [busy, setBusy] = useState<null | 'sector0' | 'starbase'>(null);
  const [error, setError] = useState<string | null>(null);
  if (!podChoice) return null;

  const choose = async (destination: 'sector0' | 'starbase') => {
    if (busy) return;
    setBusy(destination);
    setError(null);
    const r = await combatChoosePodDestination({ destination });
    setBusy(null);
    if (r?.ok) onResolved();
    else setError(r?.message ?? 'The pod controls are not responding — try again.');
  };

  return (
    <BoundedModalCard
      visible={visible}
      dismissable={false}
      gutter={16}
      overlayColor="rgba(0,0,0,0.92)"
      cardStyle={styles.container}
      bodyStyle={styles.bodyContent}
      footer={
        <View>
          <TouchableOpacity style={styles.option} onPress={() => choose('starbase')} disabled={!!busy}>
            {busy === 'starbase' ? (
              <ActivityIndicator color="#64ffda" />
            ) : (
              <>
                <Text style={styles.optionTitle}>🏰 {podChoice.planetName}</Text>
                <Text style={styles.optionSub}>
                  Your starbase — sector {podChoice.sectorNumber}. Board a ship from its garage.
                </Text>
              </>
            )}
          </TouchableOpacity>

          <TouchableOpacity style={styles.option} onPress={() => choose('sector0')} disabled={!!busy}>
            {busy === 'sector0' ? (
              <ActivityIndicator color="#64ffda" />
            ) : (
              <>
                <Text style={styles.optionTitle}>🌌 Sector 0</Text>
                <Text style={styles.optionSub}>
                  Federation Core. Board a garage ship — or take a free SS Starter.
                </Text>
              </>
            )}
          </TouchableOpacity>

          {error ? <Text style={styles.error}>{error}</Text> : null}
        </View>
      }
    >
      <Text style={styles.icon}>🛟</Text>
      <Text style={styles.title}>ESCAPE POD</Text>
      <Text style={styles.body}>
        Your ship has been destroyed — you escape in your pod just in time…
      </Text>
      <Text style={styles.body}>
        Where do you set the pod's course?
      </Text>
    </BoundedModalCard>
  );
};

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#0a192f',
    borderRadius: 16,
    width: '100%',
    maxWidth: 420,
    borderWidth: 1,
    borderColor: '#ff6b6b',
    padding: 20,
  },
  bodyContent: { alignItems: 'center' },
  icon: { fontSize: 34, marginBottom: 6 },
  title: { color: '#ff6b6b', fontSize: 20, fontWeight: '800', letterSpacing: 2, marginBottom: 10 },
  body: { color: '#ccd6f6', fontSize: 14, textAlign: 'center', marginBottom: 10, lineHeight: 20 },
  option: {
    width: '100%',
    backgroundColor: 'rgba(100,255,218,0.06)',
    borderWidth: 1,
    borderColor: '#1e2a4a',
    borderRadius: 10,
    padding: 14,
    marginTop: 10,
    minHeight: 64,
    justifyContent: 'center',
  },
  optionTitle: { color: '#64ffda', fontSize: 15, fontWeight: '700', marginBottom: 4 },
  optionSub: { color: '#8892b0', fontSize: 12, lineHeight: 17 },
  error: { color: '#ff6b6b', fontSize: 12, marginTop: 10, textAlign: 'center' },
});

export default PodChoiceModal;
