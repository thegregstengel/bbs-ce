// registry key: nav.move (3.0 E2, #508) — collapsible, default open; hideable via Customize.
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { COLORS, RADIUS, SPACING } from '../../theme';
import { SectorChip } from '../SectorChip';
import { EmptyState, Panel } from '../ui';

export interface MovePanelProps {
  neighbors: string[];
  visitedNeighborIds: Set<string>;
  /** Not connected or out of turns. */
  moveDisabled: boolean;
  /** The radius-1 sweep is already cached from this sector — peeks are free. */
  peekFree: boolean;
  connected: boolean;
  onMove: (neighborId: string) => void;
  onPeek: (neighborId: string) => void;
}

const sectorNumOf = (id: string) => id.split('-').pop() || id;

/**
 * Move — adjacent-sector MOVES (nav.move, 1 turn each), not warps. The 🔭
 * peek (#372) scans every neighbor at once, free once scanned from here.
 */
export const MovePanel: React.FC<MovePanelProps> = ({ neighbors, visitedNeighborIds, moveDisabled, peekFree, connected, onMove, onPeek }) => (
  <Panel
    title="Move"
    emoji="🧭"
    value={`${neighbors.length} · 1 turn`}
    subtitle={`🔭 Peek scans every neighbor at once (${peekFree ? 'already scanned — free' : 'costs a 1-sector scan'}).`}
    collapsible
    storageKey="nav.move"
  >
    {neighbors.length === 0 ? (
      <EmptyState text="No connections available" />
    ) : (
      <View style={styles.chips}>
        {neighbors.map((neighborId) => (
          <View key={neighborId} style={styles.chipRow}>
            <SectorChip
              sectorName={`Sector ${sectorNumOf(neighborId)}`}
              onPress={() => onMove(neighborId)}
              disabled={moveDisabled}
              visited={visitedNeighborIds.has(neighborId)}
            />
            <TouchableOpacity
              style={styles.peek}
              onPress={() => onPeek(neighborId)}
              disabled={!connected || (!peekFree && moveDisabled)}
              accessibilityRole="button"
              accessibilityLabel={`Peek into sector ${sectorNumOf(neighborId)}`}
            >
              <Text style={styles.peekText}>🔭</Text>
            </TouchableOpacity>
          </View>
        ))}
      </View>
    )}
  </Panel>
);

const styles = StyleSheet.create({
  chips: { flexDirection: 'row', flexWrap: 'wrap' },
  chipRow: { flexDirection: 'row', alignItems: 'center', marginRight: SPACING.XS },
  peek: {
    marginLeft: -4,
    marginRight: SPACING.SM,
    marginBottom: SPACING.SM,
    paddingHorizontal: SPACING.SM,
    paddingVertical: 6,
    borderRadius: RADIUS.PILL,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
  },
  peekText: { fontSize: 14 },
});
