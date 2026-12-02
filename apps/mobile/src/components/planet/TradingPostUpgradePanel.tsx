import React, { useState } from 'react';
import { planetUpgradeTradingPost } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Note, Panel, PanelSection, Requirement } from '../ui';
import type { TradingPostModel } from './tradingPostModel';
import type { PlanetPanelProps } from './types';

/**
 * Upgrade to Level N (3.0 E4, registry key `planet.tp-upgrade`). Requirements,
 * the next-level preview, the #353 payback note and the Upgrade button
 * (planetUpgradeTradingPost). At max level it renders the ⭐ line instead.
 */
export const TradingPostUpgradePanel: React.FC<PlanetPanelProps & { tp: TradingPostModel }> = ({ planet, tp, reloadPlanet }) => {
  const { refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [upgrading, setUpgrading] = useState(false);
  const { pg, level, maxLevel, nextCfg, spendable, xp, canUpgrade, discountLabel } = tp;

  if (level >= maxLevel) {
    return (
      <Panel title="Fully upgraded" emoji="⭐" accent="attention" value={`Level ${level}`}>
        <Note tone="gold">⭐ Max Level — fully upgraded Trading Post</Note>
      </Panel>
    );
  }
  if (!nextCfg) return null;

  const handleUpgradeTradingPost = async () => {
    const currentLevel = planet.tradingPostLevel ?? 1;
    if (currentLevel >= maxLevel) { toast.info('Max Level', 'Your Trading Post is already at max level.'); return; }
    const pgBenefits = `Benefits:\n• Sells up to ${nextCfg.unitsPerTick ?? ''} units per 4-hour tick\n• Prices stay ${discountLabel} below the regional rate`;
    const legacyBenefits = `XP Required: ${nextCfg.xpRequired.toLocaleString()}\nYour XP: ${xp.toLocaleString()}\n\nBenefits:\n• Stock cap: ${nextCfg.stockCap ?? 0} units per commodity\n• Prices: ${nextCfg.discountPct * 100}% below standard\n• Better margins for you`;
    confirm({
      title: `Upgrade to Level ${currentLevel + 1}`,
      message: `Cost: ${nextCfg.buildCost.toLocaleString()} cr\n${pg ? pgBenefits : legacyBenefits}`,
      confirmText: 'Upgrade',
      onConfirm: async () => {
        setUpgrading(true);
        try {
          const response = await planetUpgradeTradingPost({ planetId: planet.id });
          if (response.ok) {
            toast.success('Upgraded!', response.data?.message || `Trading Post upgraded to Level ${currentLevel + 1}!`);
            await reloadPlanet();
            await refreshProfile();
          } else {
            toast.error('Failed', response.message || 'Upgrade failed');
          }
        } catch (err: any) {
          toast.error('Error', err.message || 'Upgrade failed');
        } finally {
          setUpgrading(false);
        }
      },
    });
  };

  return (
    <Panel title={`Upgrade to Level ${level + 1}`} emoji="⬆️" value={`${nextCfg.buildCost.toLocaleString()} cr`} collapsible storageKey="planet.tp-upgrade">
      <Requirement met={spendable >= nextCfg.buildCost}>
        {nextCfg.buildCost.toLocaleString()} cr{pg ? ' in your wallet' : ''} (you have {spendable.toLocaleString()})
      </Requirement>
      {nextCfg.xpRequired > 0 && (
        <Requirement met={xp >= nextCfg.xpRequired}>
          {nextCfg.xpRequired.toLocaleString()} XP (you have {xp.toLocaleString()})
        </Requirement>
      )}
      <PanelSection title={`Level ${level + 1} benefits`} />
      {pg ? <Note>• Sells up to {nextCfg.unitsPerTick ?? ''} units per 4-hour tick</Note> : <Note>• Stock cap: {nextCfg.stockCap ?? 0} units per commodity</Note>}
      <Note>• Prices: {nextCfg.discountPct * 100}% below standard</Note>
      {planet.payback?.tradingPost && planet.payback.tradingPost.toLevel === level + 1 && (
        <Note tone={planet.payback.tradingPost.paybackDays === null ? 'warn' : 'gold'}>💰 {planet.payback.tradingPost.note}</Note>
      )}
      <Button label={canUpgrade ? `Upgrade to Level ${level + 1} (${nextCfg.buildCost.toLocaleString()} cr)` : 'Requirements Not Met'} onPress={() => void handleUpgradeTradingPost()} disabled={!canUpgrade} busy={upgrading} />
    </Panel>
  );
};
