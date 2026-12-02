import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useNavActions } from '../../../hooks/useNavActions';
import { SURFACE, TEXT } from '../../../theme';
import { BoundedModalCard, Panel } from '../../ui';
import { ActionButton, Hint, TextField } from '../controls';

/**
 * Navigation Beacons — registry key `bridge.beacons` (3.0 E3, #509).
 * Deploy a beacon (consumes one from inventory) to mark this sector for
 * other players. The name prompt is a BoundedModalCard (was a raw Modal).
 */
export interface BeaconsPanelProps {
  sectorId: string | null | undefined;
  beaconsAboard: number;
  isConnected: boolean;
  onChanged: () => Promise<void> | void;
}

export const BeaconsPanel: React.FC<BeaconsPanelProps> = ({ sectorId, beaconsAboard, isConnected, onChanged }) => {
  const { deployBeacon } = useNavActions();
  const [promptVisible, setPromptVisible] = useState(false);
  const [name, setName] = useState('');

  const open = () => {
    setName('');
    setPromptVisible(true);
  };

  // THE deploy path (hooks/useNavActions) — shared with the SectorDetail sheet.
  const confirmDeploy = async () => {
    if (!name.trim()) {
      await deployBeacon(sectorId, name); // toasts "name is required"
      return;
    }
    setPromptVisible(false);
    if (await deployBeacon(sectorId, name)) await onChanged();
  };

  return (
    <Panel title="Navigation Beacons" emoji="📡" value={`${beaconsAboard} aboard`} accent="info" collapsible storageKey="bridge.beacons">
      <Hint>Deploy a beacon to mark this sector for other players.</Hint>
      {beaconsAboard > 0 ? (
        <ActionButton label="Deploy Beacon" onPress={open} disabled={!isConnected} />
      ) : (
        <Hint>Buy at a starport's Supply shop</Hint>
      )}

      <BoundedModalCard
        visible={promptVisible}
        onClose={() => setPromptVisible(false)}
        title="DEPLOY BEACON"
        cardStyle={SURFACE.modal}
        footer={
          <View style={styles.actions}>
            <ActionButton label="Cancel" tone="ghost" onPress={() => setPromptVisible(false)} style={styles.actionBtn} />
            <ActionButton label="Deploy" onPress={() => void confirmDeploy()} style={styles.actionBtn} />
          </View>
        }
      >
        <Text style={styles.prompt}>Enter a name for this beacon (max 15 chars):</Text>
        <TextField value={name} onChangeText={(t) => setName(t.slice(0, 15))} placeholder="Beacon name" maxLength={15} autoFocus />
      </BoundedModalCard>
    </Panel>
  );
};

const styles = StyleSheet.create({
  prompt: { ...TEXT.ROW_DETAIL, marginBottom: 10 },
  actions: { flexDirection: 'row', gap: 10 },
  actionBtn: { flex: 1 },
});
