import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { COLORS } from '../../theme';
import { Panel, Row } from '../ui';

/**
 * Log panel — registry key `ship.log` (3.0 E3, #509). The Flight Log (gap
 * #28): the viewer's 8 most recent sector visits off `screens.ship`.
 * Read-only by design — jumping to a sector is the Nav screen's warp panel
 * (#831), so no second set of warp buttons here. Default collapsed.
 */
export interface FlightLogEntry {
  sectorId: string;
  galaxyId: string;
  lastVisited: any;
  visitCount: number;
  sectorType: string;
  territory?: string;
}

const whenLabel = (value: any): string => {
  const ms = value ? Date.parse(typeof value === 'string' ? value : String(value)) : NaN;
  if (!Number.isFinite(ms)) return '';
  const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
};

export const LogPanel: React.FC<{ recentSectors: FlightLogEntry[] }> = ({ recentSectors }) => {
  if (recentSectors.length === 0) return null;
  return (
    <Panel
      title="Flight Log"
      emoji="🧭"
      value={`${recentSectors.length}`}
      subtitle={`Last ${recentSectors.length} sector${recentSectors.length === 1 ? '' : 's'} visited`}
      accent="info"
      collapsible
      storageKey="ship.log"
      defaultCollapsed
    >
      {recentSectors.map((s) => (
        <Row
          key={s.sectorId}
          title={`Sector ${s.sectorId}`}
          detail={s.sectorType || undefined}
          value={
            <Text style={[styles.when, s.territory === 'federation' && styles.fed, s.territory === 'pirate' && styles.pirate]}>
              {whenLabel(s.lastVisited)}
              {s.visitCount > 1 ? ` · ×${s.visitCount}` : ''}
            </Text>
          }
        />
      ))}
    </Panel>
  );
};

const styles = StyleSheet.create({
  when: { color: COLORS.TEXT_SECONDARY, fontSize: 12, marginLeft: 8 },
  fed: { color: COLORS.TEAL },
  pirate: { color: COLORS.RED },
});
