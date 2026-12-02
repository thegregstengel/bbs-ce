import React, { useCallback, useState } from 'react';
import { isPg } from '../../../services/backend';
import { PlanetListCard } from '../PlanetListCard';
import { PortStakeListCard } from '../PortStakeListCard';
import { Panel } from '../ui';

/**
 * Holdings panel — registry key `ship.holdings` (3.0 E3, #509).
 * My Planets (Epic #830 / #812) + My Stakes (W2 #364, pg only) as two
 * Collapsible sections; the header value shows the counts once either
 * list has loaded.
 */
export const HoldingsPanel: React.FC = () => {
  const [planets, setPlanets] = useState<number | null>(null);
  const [stakes, setStakes] = useState<number | null>(null);
  const onPlanets = useCallback((n: number) => setPlanets(n), []);
  const onStakes = useCallback((n: number) => setStakes(n), []);

  const parts: string[] = [];
  if (planets !== null) parts.push(`${planets} planet${planets === 1 ? '' : 's'}`);
  if (stakes !== null) parts.push(`${stakes} stake${stakes === 1 ? '' : 's'}`);

  return (
    <Panel title="Holdings" emoji="🏛️" value={parts.length > 0 ? parts.join(' · ') : undefined} accent="economy" collapsible storageKey="ship.holdings">
      <PlanetListCard scope="player" onCount={onPlanets} />
      {isPg() && <PortStakeListCard onCount={onStakes} />}
    </Panel>
  );
};
