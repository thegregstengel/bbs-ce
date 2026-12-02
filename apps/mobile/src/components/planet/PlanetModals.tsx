import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { COLORS, SPACING, SURFACE, TEXT } from '../../theme';
import { BoundedModalCard, Button, Field, Note } from '../ui';

/** Rename Planet (issue #820) on BoundedModalCard (3.0 E4). */
export const PlanetRenameModal: React.FC<{
  visible: boolean;
  value: string;
  onChange: (v: string) => void;
  busy: boolean;
  onCancel: () => void;
  onSave: () => void;
}> = ({ visible, value, onChange, busy, onCancel, onSave }) => (
  <BoundedModalCard
    visible={visible}
    onClose={onCancel}
    title="RENAME PLANET"
    cardStyle={SURFACE.modal}
    footer={
      <View style={styles.buttons}>
        <Button tone="ghost" label="Cancel" onPress={onCancel} disabled={busy} style={styles.half} />
        <Button label="Save" onPress={onSave} busy={busy} disabled={value.trim().length < 3} style={styles.half} />
      </View>
    }
  >
    <Field placeholder="Enter planet name" value={value} onChangeText={onChange} maxLength={30} autoFocus />
    <Note>{value.trim().length}/30 characters (min 3)</Note>
  </BoundedModalCard>
);

/** Attack Result on BoundedModalCard (3.0 E4) — the raid outcome, verbatim from planetAttack. */
export const PlanetAttackResultModal: React.FC<{ result: any | null; onClose: () => void }> = ({ result, onClose }) => (
  <BoundedModalCard
    visible={!!result}
    onClose={onClose}
    title={result?.attackerWins ? '⚔️ RAID SUCCESSFUL' : '💀 ATTACK REPELLED'}
    cardStyle={[SURFACE.modal, { borderLeftWidth: 3, borderLeftColor: result?.attackerWins ? COLORS.TEAL : COLORS.RED }]}
    footer={<Button label="Close" onPress={onClose} />}
  >
    {result?.attackerWins ? (
      <>
        <Text style={styles.line}>Plundered: {result?.lootSummary || 'nothing'}</Text>
        <Text style={styles.line}>Your losses: {result?.attritionSummary || 'none'}</Text>
        <Text style={styles.line}>Garrison: {result?.garrisonBefore} → {result?.garrisonAfter} fighters</Text>
        {result?.garrisonAfter === 0 && <Text style={styles.highlight}>🏴 Garrison destroyed — this planet can now be captured!</Text>}
      </>
    ) : (
      <>
        <Text style={styles.line}>
          {result?.hullDamage !== undefined
            ? `The garrison repelled your attack. Your losses: ${result?.attritionSummary || 'none'}.`
            : 'The garrison repelled your attack. Your ship has been DISABLED and you lost all fighters and shields.'}
        </Text>
        {result?.shipDestroyed && <Text style={styles.highlight}>💥 Your ship was DESTROYED — you escaped in your pod just in time…</Text>}
        <Text style={styles.line}>Garrison: {result?.garrisonBefore} → {result?.garrisonAfter} fighters</Text>
      </>
    )}
  </BoundedModalCard>
);

const styles = StyleSheet.create({
  buttons: { flexDirection: 'row', gap: SPACING.SM },
  half: { flex: 1, marginTop: 0 },
  line: { ...TEXT.BODY, marginBottom: 6 },
  highlight: { ...TEXT.BODY, color: COLORS.GOLD, fontWeight: '700', marginBottom: 6 },
});
