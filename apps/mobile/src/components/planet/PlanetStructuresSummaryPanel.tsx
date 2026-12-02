import React from 'react';
import { KV, Panel } from '../ui';
import { titleCase, type PlanetData } from './types';

export const STRUCTURE_EMOJIS: Record<string, string> = {
  warehouse: '🏗️',
  habitat: '🏠',
  factory: '🏭',
  shield: '🛡️',
  barracks: '🪖',
  citadel: '🏰',
};

/** Structures summary (3.0 E4, registry key `planet.structures-summary`) — Overview › one level line per structure. */
export const PlanetStructuresSummaryPanel: React.FC<{ planet: PlanetData }> = ({ planet }) => {
  const entries = Object.entries(planet.structures);
  const total = entries.reduce((sum, [, lvl]) => sum + (lvl ?? 0), 0);
  return (
    <Panel title="Structures" emoji="🏗️" value={`${total} levels`} collapsible storageKey="planet.structures-summary">
      {entries.map(([type, level]) => (
        <KV key={type} label={`${STRUCTURE_EMOJIS[type] ?? ''} ${titleCase(type)}`} value={`Level ${level}`} />
      ))}
    </Panel>
  );
};
