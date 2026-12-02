import React, { useState } from 'react';
import { planetLand, planetLaunch } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { useToast } from '../../contexts/ToastContext';
import { CorpShipPoolCard } from '../corporations/CorpShipPoolCard';
import { HangarPanel } from '../ship/HangarPanel';
import { Button, Note, Panel, PanelSection } from '../ui';
import type { PlanetData, PlanetPanelProps } from './types';

/** Which Ships units this caller sees (mirrors the old per-section guards). */
export function shipsVisibility(planet: PlanetData, starbaseInfo: any | null, isPlanetOwner: boolean) {
  const landing = !!planet.canManage;
  const starbaseBuilt = planet.starbase?.built === true;
  // Corp ship pool (#899 / item 23): pg — the server decides visibility (pool
  // != null ⇔ member of the owning corp) and donate/claim are in-sector ops.
  const pool = starbaseBuilt && (isPg() ? starbaseInfo?.pool != null && starbaseInfo?.inSector === true : !!planet.corpId && !!(planet.canAccess || planet.canManage));
  // Gap #34: a corp Starbase is a storage point for every member — the owner
  // already has a Hangar in the Starbase panel; this is for everyone else.
  const corpHangar = pool && !isPlanetOwner;
  return { landing, pool, corpHangar, any: landing || pool };
}

/**
 * Ships (3.0 E4, registry key `planet.ships`, collapsed). Ship Landing
 * (planetLand / planetLaunch, #1006/#1007) + the corp member's Hangar + the
 * Corp Ship Pool card (left as-is — E3 owns it) in one group.
 */
export const PlanetShipsPanel: React.FC<PlanetPanelProps & { starbaseInfo: any | null; isPlanetOwner: boolean }> = ({ planetId, planet, starbaseInfo, isPlanetOwner, reloadPlanet }) => {
  const { toast } = useToast();
  const [landing, setLanding] = useState(false);
  const show = shipsVisibility(planet, starbaseInfo, isPlanetOwner);
  if (!show.any) return null;
  const landedHere = !!(planet as any).viewerLandedHere;

  const launch = async () => {
    setLanding(true);
    try {
      const resp = await planetLaunch();
      if (resp.ok) { toast.success('Launched', 'Your ship has left the planet surface.'); await reloadPlanet(); }
      else { toast.error('Failed', resp.message || 'Could not launch'); }
    } catch { toast.error('Failed', 'Could not launch'); }
    finally { setLanding(false); }
  };
  const land = async () => {
    setLanding(true);
    try {
      const resp = await planetLand({ planetId });
      if (resp.ok) { toast.success('Landed', 'Your ship is parked and protected behind the planet.'); await reloadPlanet(); }
      else { toast.error('Cannot Land', resp.message || 'You must be in the planet’s sector and own it.'); }
    } catch { toast.error('Failed', 'Could not land'); }
    finally { setLanding(false); }
  };

  return (
    <Panel title="Ships" emoji="🛬" value={show.landing ? (landedHere ? 'Landed' : 'In orbit') : undefined} collapsible storageKey="planet.ships" defaultCollapsed>
      {show.landing && (
        <>
          <PanelSection title="Ship landing" />
          {landedHere ? (
            <>
              <Note tone="body">Your ship is parked on this planet — hidden from the sector and protected. Enemies must capture the planet before they can attack you.</Note>
              <Button label={landing ? 'Launching…' : '🚀 Launch'} onPress={() => void launch()} disabled={landing} />
            </>
          ) : (
            <>
              <Note tone="body">Park your ship here to shelter behind the planet's defenses. While landed you can't be directly attacked — an enemy must capture the planet first. Moving or warping launches automatically.</Note>
              <Button label={landing ? 'Landing…' : '🛬 Land Ship Here'} onPress={() => void land()} disabled={landing} />
            </>
          )}
        </>
      )}
      {show.corpHangar && (
        <>
          <PanelSection title="🛸 Hangar" />
          <Note tone="body">Swap your active ship at your corporation's Starbase.</Note>
          <HangarPanel allowSell={false} />
        </>
      )}
      {show.pool && (
        <>
          <PanelSection title="Corp ship pool" />
          <CorpShipPoolCard planetId={planetId} />
        </>
      )}
    </Panel>
  );
};
