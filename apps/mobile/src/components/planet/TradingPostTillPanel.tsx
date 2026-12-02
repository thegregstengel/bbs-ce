import React, { useState } from 'react';
import { planetCollectTradingPost } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Note, Panel } from '../ui';
import type { PlanetPanelProps } from './types';

/**
 * Till (3.0 E4, registry key `planet.tp-till`, accent economy). pg: sales
 * accrue here; the owner collects in person (planetCollectTradingPost).
 */
export const TradingPostTillPanel: React.FC<PlanetPanelProps & { tillCredits: number }> = ({ planet, tillCredits, reloadPlanet }) => {
  const { refreshProfile } = usePlayerProfile();
  const { toast } = useToast();
  const [collecting, setCollecting] = useState(false);

  const handleCollectTill = async () => {
    setCollecting(true);
    try {
      const response = await planetCollectTradingPost({ planetId: planet.id });
      if (response.ok) {
        toast.success('Till Collected', `${(response.data?.collected ?? 0).toLocaleString()} credits moved to your wallet.`);
        await reloadPlanet();
        await refreshProfile();
      } else {
        toast.error('Cannot Collect', response.message || 'Collection failed');
      }
    } catch (err: any) {
      toast.error('Error', err.message || 'Collection failed');
    } finally {
      setCollecting(false);
    }
  };

  return (
    <Panel title="Till" emoji="💰" accent="economy" value={`${tillCredits.toLocaleString()} cr`} panelKey="planet.tp-till">
      <Note tone="body">{tillCredits.toLocaleString()} credits accrued from sales.</Note>
      <Button label={collecting ? 'Collecting…' : 'Collect Till'} onPress={() => void handleCollectTill()} disabled={tillCredits <= 0 || collecting} />
    </Panel>
  );
};
