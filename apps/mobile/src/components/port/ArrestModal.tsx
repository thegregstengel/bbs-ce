import React from 'react';
import { Text, StyleSheet, TouchableOpacity } from 'react-native';
import { BoundedModalCard } from '../BoundedModalCard';

export interface ArrestInfo {
  faction: 'federation' | 'pirate';
  amount?: number;
  message?: string;
}

interface ArrestModalProps {
  visible: boolean;
  arrest: ArrestInfo | null;
  onDismiss: () => void;
}

const FACTION_LABEL: Record<ArrestInfo['faction'], { name: string; icon: string; force: string }> = {
  federation: { name: 'Federation', icon: '🛡️', force: 'Stardock Security' },
  pirate: { name: 'Syndicate', icon: '☠️', force: 'Haven Enforcers' },
};

/**
 * Arrest-at-dock (factions §4 / walkthrough §14): docking at a faction's
 * capital while that faction holds a bounty on you. The seizure already
 * happened server-side (wallet only, warrant cleared, public feed) — this
 * modal is the DRAMA. The blocked dock succeeds on the next attempt.
 *
 * Not dismissable: the player acknowledges the arrest via the button.
 */
export const ArrestModal: React.FC<ArrestModalProps> = ({ visible, arrest, onDismiss }) => {
  if (!arrest) return null;
  const f = FACTION_LABEL[arrest.faction] ?? FACTION_LABEL.federation;
  return (
    <BoundedModalCard
      visible={visible}
      onClose={onDismiss}
      dismissable={false}
      gutter={16}
      overlayColor="rgba(0,0,0,0.92)"
      cardStyle={styles.container}
      bodyStyle={styles.bodyContent}
      footer={
        <TouchableOpacity style={styles.option} onPress={onDismiss}>
          <Text style={styles.optionTitle}>Walk away quietly</Text>
        </TouchableOpacity>
      }
    >
      <Text style={styles.icon}>🚨</Text>
      <Text style={styles.title}>ARRESTED AT DOCK</Text>
      <Text style={styles.badge}>{f.icon} {f.force}</Text>
      <Text style={styles.body}>
        {arrest.message ??
          `${f.name} security impounds your ship the moment you dock. Your outstanding bounty is seized from your wallet — the warrant is settled.`}
      </Text>
      {typeof arrest.amount === 'number' && (
        <Text style={styles.amount}>−{arrest.amount.toLocaleString()} cr</Text>
      )}
      <Text style={styles.sub}>Your bank vault was never touched. You are free to dock again.</Text>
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
  title: { color: '#ff6b6b', fontSize: 20, fontWeight: '800', letterSpacing: 2, marginBottom: 6 },
  badge: { color: '#ffd700', fontSize: 13, fontWeight: '700', marginBottom: 10 },
  body: { color: '#ccd6f6', fontSize: 14, textAlign: 'center', marginBottom: 10, lineHeight: 20 },
  amount: { color: '#ff6b6b', fontSize: 24, fontWeight: '800', marginBottom: 8 },
  sub: { color: '#8892b0', fontSize: 12, textAlign: 'center', marginBottom: 4, lineHeight: 17 },
  option: {
    width: '100%',
    backgroundColor: 'rgba(100,255,218,0.06)',
    borderWidth: 1,
    borderColor: '#1e2a4a',
    borderRadius: 10,
    padding: 14,
    marginTop: 10,
    alignItems: 'center',
  },
  optionTitle: { color: '#64ffda', fontSize: 15, fontWeight: '700' },
});

export default ArrestModal;
