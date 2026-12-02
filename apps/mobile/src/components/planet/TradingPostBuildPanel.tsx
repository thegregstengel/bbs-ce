import React, { useState } from 'react';
import { planetBuildTradingPost } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Note, Panel, PanelSection, Requirement } from '../ui';
import type { TradingPostModel } from './tradingPostModel';
import type { PlanetPanelProps } from './types';

/**
 * Build a Trading Post (3.0 E4, registry key `planet.tp-build`). Owner view
 * when no post exists: the requirements, the Level 1 preview, the #353
 * payback note and the Build button (planetBuildTradingPost).
 */
export const TradingPostBuildPanel: React.FC<PlanetPanelProps & { tp: TradingPostModel }> = ({ planet, tp, reloadPlanet }) => {
  const { refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [building, setBuilding] = useState(false);
  const { pg, rules, buildCost, discountLabel, warehouseLevel, spendable, canBuild } = tp;

  const handleBuildTradingPost = async () => {
    // Legacy prereq only — pg trading posts have no warehouse gate.
    if (!pg && warehouseLevel < 2) {
      toast.error('Prerequisite Not Met', `Warehouse Level 2 required. Your warehouse is Level ${warehouseLevel}. Upgrade your warehouse first.`);
      return;
    }
    // pg build spends the WALLET only; legacy allowed wallet+bank.
    if (spendable < buildCost) {
      toast.error('Insufficient Credits', `Building a Trading Post costs ${buildCost.toLocaleString()} cr. You have ${spendable.toLocaleString()} cr${pg ? ' in your wallet' : ''}.`);
      return;
    }
    const pgDetails = `Level 1 Trading Post:\n• Sells up to ${rules?.unitsPerTickPerLevel ?? 20} units per 4-hour tick\n• Prices ${discountLabel} below the regional rate\n• Proceeds accrue in the till — collect them here\n• You stock it from planet storage`;
    const legacyDetails = `Level 1 Trading Post:\n• 100 units per commodity\n• 50% below standard prices\n• You earn 80% of every sale\n• Stock refills from planet storage every 4 hours`;
    confirm({
      title: 'Build Trading Post',
      message: `Build a Trading Post on ${planet.name}?\n\nCost: ${buildCost.toLocaleString()} cr${pg ? '' : '\nPrereq: Warehouse Level 2'}\n\n${pg ? pgDetails : legacyDetails}\n\nThis is permanent and cannot be demolished.`,
      confirmText: 'Build',
      onConfirm: async () => {
        setBuilding(true);
        try {
          const response = await planetBuildTradingPost({ planetId: planet.id });
          if (response.ok) {
            toast.success('Trading Post Built!', response.data?.message || 'Your Trading Post is now open for business!');
            await reloadPlanet();
            await refreshProfile();
          } else {
            toast.error('Failed', response.message || 'Could not build Trading Post');
          }
        } catch (err: any) {
          toast.error('Error', err.message || 'Build failed');
        } finally {
          setBuilding(false);
        }
      },
    });
  };

  return (
    <Panel title="Build a Trading Post" emoji="🏪" accent="economy" value={`${buildCost.toLocaleString()} cr`} panelKey="planet.tp-build">
      <Note tone="body">
        {pg
          // The v1 "80% straight to your bank" line was never true on pg:
          // every sale — the 4h tick's and a visiting captain's — lands in
          // the till, which is why the till can be robbed.
          ? 'A Trading Post sells your stock to passing captains and to the 4-hour tick. Every credit lands in the till on the post, which you collect here in person — and which a pirate can rob.'
          : 'A Trading Post lets other players buy commodities from your planet. You earn 80% of every sale, automatically deposited to your bank.'}
      </Note>
      <PanelSection title="Requirements" />
      {!pg && <Requirement met={warehouseLevel >= 2}>Warehouse Level 2 (yours: {warehouseLevel})</Requirement>}
      <Requirement met={spendable >= buildCost}>
        {buildCost.toLocaleString()} cr{pg ? ' in your wallet' : ''} (yours: {spendable.toLocaleString()})
      </Requirement>
      <PanelSection title="Level 1 Trading Post" />
      {pg ? (
        <>
          <Note>• Sells up to {rules?.unitsPerTickPerLevel ?? 20} units per 4-hour tick</Note>
          <Note>• Prices {discountLabel} below the regional rate</Note>
          <Note>• Proceeds accrue in the till — collect them here</Note>
          <Note>• You stock it from planet storage</Note>
        </>
      ) : (
        <>
          <Note>• 100 units per commodity</Note>
          <Note>• 50% below standard prices</Note>
          <Note>• You earn 80% of every sale</Note>
          <Note>• Restocks from planet storage every 4h</Note>
        </>
      )}
      <Note>• Permanent — cannot be demolished</Note>
      {planet.payback?.tradingPost && planet.payback.tradingPost.toLevel === 1 && (
        <Note tone={planet.payback.tradingPost.paybackDays === null ? 'warn' : 'gold'}>💰 {planet.payback.tradingPost.note}</Note>
      )}
      <Button label={canBuild ? `Build Trading Post (${buildCost.toLocaleString()} cr)` : 'Requirements Not Met'} onPress={() => void handleBuildTradingPost()} disabled={!canBuild} busy={building} />
    </Panel>
  );
};
