// registry key: nav.wormholes (3.0 E2, #508) — legend accent, default open, not hideable.
import React from 'react';
import { useNavActions } from '../../hooks/useNavActions';
import { Panel, Row } from '../ui';

export interface Wormhole {
  id: string;
  name: string;
  stability: string;
  bidirectional: boolean;
  destination: string;
}

export interface WormholesPanelProps {
  wormholes: Wormhole[];
  /** Fired after a transit resolves (the screen reloads). */
  onTransited: () => void;
}

export const WormholesPanel: React.FC<WormholesPanelProps> = ({ wormholes, onTransited }) => {
  const { transitWormhole } = useNavActions();

  if (wormholes.length === 0) return null;

  // THE transit path (hooks/useNavActions) — shared with the SectorDetail sheet.
  const handleUse = (wormhole: Wormhole) => transitWormhole(wormhole, onTransited);

  return (
    <Panel title="Wormholes" emoji="🌀" value={wormholes.length} accent="legend" collapsible storageKey="nav.wormholes">
      {wormholes.map((wh) => (
        <Row
          key={wh.id}
          pill={wh.stability === 'unstable' ? '⚠️' : '✅'}
          pillTone="purple"
          title={wh.name}
          detail={`${wh.stability === 'unstable' ? 'Unstable' : 'Stable'} · ${wh.bidirectional ? 'Bidirectional' : 'One-way'} · 1 turn`}
          action={{ label: 'Transit →', onPress: () => handleUse(wh) }}
        />
      ))}
    </Panel>
  );
};
