// registry key: captain.ladder (3.0 E6b) — collapsible `captain.ladder`, collapsed by default.
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { COLORS, TEXT } from '../../theme';
import { Panel } from '../ui';
import { UnlockLadderBody, useNextUnlocks } from '../help/UnlockLadder';

/**
 * Unlock Ladder — the Captain page's copy of the Captain's Log ladder: the
 * same `UnlockLadderBody` the Nav card opens in its modal, mounted as a
 * Panel. The page mounts only while open, so the `progression.nextUnlocks`
 * read happens on demand. Hides on an older server / a blip, like the card.
 */
export const UnlockLadderPanel: React.FC<{ refreshKey: number }> = ({ refreshKey }) => {
  const { data, failed } = useNextUnlocks(refreshKey);
  if (failed || !data) return null;

  return (
    <Panel
      title="Unlock Ladder"
      emoji="📜"
      accent="info"
      value={
        <Text style={styles.level}>
          Level {data.level}
          {data.maxLevel ? <Text style={styles.dim}> / {data.maxLevel}</Text> : null}
        </Text>
      }
      collapsible
      storageKey="captain.ladder"
      defaultCollapsed
    >
      <UnlockLadderBody data={data} />
    </Panel>
  );
};

const styles = StyleSheet.create({
  level: { ...TEXT.PANEL_VALUE },
  dim: { color: COLORS.TEXT_SECONDARY, fontWeight: '400' },
});
