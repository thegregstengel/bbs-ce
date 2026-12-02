import React from 'react';
import type { DirectoryEntry, StarportPlaceId } from '../../../services/portDirectory';
import type { AccentKey } from '../../theme';
import { Panel, Row } from '../ui';

/** The faction's accent for a starport's chrome (federation blue · pirate red · neutral teal). */
export function starportAccent(faction: string | null | undefined): AccentKey {
  if (faction === 'federation') return 'federation';
  if (faction === 'pirate') return 'danger';
  return 'info';
}

/** The place whose signage is faction-specific but whose job is "Missions" (the Contracts sub-tab on Ship is retired — E3). */
export const PLACE_LABEL_OVERRIDES: Partial<Record<StarportPlaceId, string>> = { contracts: 'Missions' };

/**
 * Station Directory → ONE "Services" Panel of rows (3.0 E4, registry key
 * `starport.services`; the same Dock pattern as the Port tab). `place` rows
 * open a starport page; `service` rows hand back to NavScreen, which owns
 * the port sub-screens. Which rows appear is catalog data (portDirectory).
 */
export const StarportDirectoryPanel: React.FC<{
  starportName: string;
  faction: string | null | undefined;
  directory: DirectoryEntry[];
  onVisitPlace: (place: StarportPlaceId) => void;
  onServiceSelect?: (service: string) => void;
}> = ({ starportName, faction, directory, onVisitPlace, onServiceSelect }) => {
  // v2.0.7: neutral branch — the Merchant Exchange maps to 'neutral' and used to render as "Pirate".
  const factionLabel = faction && faction !== 'unincorporated' ? (faction === 'federation' ? 'Federation' : faction === 'pirate' ? 'Pirate' : 'Independent') : undefined;
  return (
    <Panel title={starportName} emoji="🏭" subtitle="Station Directory" value={factionLabel} accent={starportAccent(faction)} panelKey="starport.services">
      {directory.map((entry) => (
        <Row
          key={entry.key}
          emoji={entry.icon}
          title={entry.kind === 'place' && entry.place ? PLACE_LABEL_OVERRIDES[entry.place] ?? entry.name : entry.name}
          detail={entry.kind === 'place' && entry.place && PLACE_LABEL_OVERRIDES[entry.place] ? `${entry.name} · ${entry.description}` : entry.description}
          onPress={() => {
            if (entry.kind === 'place' && entry.place) onVisitPlace(entry.place);
            else if (entry.service) onServiceSelect?.(entry.service);
          }}
        />
      ))}
    </Panel>
  );
};
