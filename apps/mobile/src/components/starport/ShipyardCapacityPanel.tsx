import React from 'react';
import { shipUpgrade } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { buildPricingBreakdown } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { Note, Panel, PanelSection, Row } from '../ui';
import type { ShipyardCtx } from './types';

type CapStat = 'fighters' | 'torps' | 'shields';
interface Tier { tier: number; name: string; cost: number; status: string }

/**
 * Capacity (3.0 E4, registry key `shipyard.capacity`, collapsed). Cargo hold
 * tiers + Shield / Fighter bay / Torpedo bay tier ladders (#972) as rows:
 * ✅ purchased · ▶ next (Install action) · 🔒 locked (Jump — #587). Driven by
 * shipInfo.holdTiers / combatTiers — the server's ladder, nothing priced here.
 */
export const ShipyardCapacityPanel: React.FC<{ ctx: ShipyardCtx }> = ({ ctx }) => {
  const { shipInfo, busy, setBusy, surfaceFailure, reloadShipInfo, reputationPricing } = ctx;
  const { playerProfile: profile, updateCredits } = usePlayerProfile();
  const { toast, confirm } = useToast();

  const installThrough = (
    stat: CapStat | 'holds',
    ladder: Array<Tier & { gain: number }>,
    target: Tier & { gain: number },
    unitLabel: string,
    successDetail: string
  ) => {
    if (!shipInfo || busy) return;
    const steps = ladder.filter((t) => t.status !== 'purchased' && t.tier <= target.tier);
    if (steps.length === 0) return;
    const totalCost = steps.reduce((n, t) => n + t.cost, 0);
    const totalGain = steps.reduce((n, t) => n + t.gain, 0);
    if (totalCost > (profile?.credits || 0)) {
      toast.error('Insufficient Funds', `You need ${totalCost.toLocaleString()} credits to reach ${target.name}.`);
      return;
    }
    const multi = steps.length > 1;
    confirm({
      title: multi ? `Jump to ${target.name}` : `Install ${target.name}`,
      message:
        stat === 'holds'
          ? multi
            ? `Buy hold tiers through ${target.name} for ${totalCost.toLocaleString()} credits? Adds +${totalGain} cargo holds.`
            : `Install ${target.name} for ${totalCost.toLocaleString()} credits? Adds +${totalGain} cargo holds to your ship. This is a permanent upgrade.`
          : multi
            ? `Buy ${unitLabel} tiers through ${target.name} for ${totalCost.toLocaleString()} credits? Permanently raises max ${unitLabel} by +${totalGain}.`
            : `Install ${target.name} for ${totalCost.toLocaleString()} credits? Permanently raises your max ${unitLabel} capacity by +${totalGain}.`,
      confirmText: multi ? 'Jump' : 'Install',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        try {
          setBusy(true);
          updateCredits(-totalCost);
          const response = await shipUpgrade({
            shipId: shipInfo.id,
            stat,
            ...(multi ? { toTier: target.tier } : {}),
          });
          if (response.ok) {
            await reloadShipInfo();
            toast.success(multi ? `Upgraded to ${target.name}` : `${target.name} Installed`, successDetail);
          } else {
            updateCredits(totalCost);
            surfaceFailure('Upgrade Failed', response, 'Unable to complete upgrade');
          }
        } catch (err) {
          console.error(stat === 'holds' ? 'Hold tier upgrade error:' : 'Combat tier upgrade error:', err);
          updateCredits(totalCost);
          toast.error('Upgrade Failed', 'Unable to complete upgrade');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const tierRow = (
    key: string,
    tier: Tier,
    gain: number,
    unitLabel: string,
    onInstall: (() => void) | undefined,
    actionLabel: string
  ) => (
    <Row
      key={key}
      pill={tier.status === 'purchased' ? '✅' : tier.status === 'next' ? '▶' : '🔒'}
      pillTone={tier.status === 'purchased' ? 'teal' : tier.status === 'next' ? 'gold' : 'dim'}
      title={tier.name}
      detail={`+${gain} ${unitLabel} · ${tier.cost.toLocaleString()} cr`}
      muted={tier.status === 'locked' && !onInstall}
      action={onInstall ? { label: busy ? '…' : actionLabel, onPress: onInstall, disabled: busy } : undefined}
    />
  );

  const holdTiers: Array<Tier & { holdsGain: number; gain?: number }> = shipInfo.holdTiers || [];
  const holdLadder: Array<Tier & { gain: number }> = holdTiers.map((t) => ({ ...t, gain: t.holdsGain }));
  const combat: Array<{ stat: CapStat; icon: string; title: string; unitLabel: string }> = [
    { stat: 'shields', icon: '⚡', title: 'Shield generator', unitLabel: 'shields' },
    { stat: 'fighters', icon: '🛩️', title: 'Fighter bay', unitLabel: 'fighters' },
    { stat: 'torps', icon: '🚀', title: 'Torpedo bay', unitLabel: 'torpedoes' },
  ];

  return (
    <Panel title="Capacity" emoji="📦" value={`${shipInfo.stats?.holds || 0} holds`} collapsible storageKey="shipyard.capacity" defaultCollapsed>
      <PanelSection title={`📦 Cargo holds · current ${shipInfo.stats?.holds || 0}`} />
      {holdLadder.map((tier) => {
        const actionable = tier.status === 'next' || tier.status === 'locked';
        return tierRow(
          `holds-${tier.tier}`,
          tier,
          tier.gain,
          'holds',
          actionable
            ? () =>
                installThrough(
                  'holds',
                  holdLadder,
                  tier,
                  'holds',
                  `+${holdLadder.filter((t) => t.status !== 'purchased' && t.tier <= tier.tier).reduce((n, t) => n + t.gain, 0)} cargo holds added to your ship!`
                )
            : undefined,
          tier.status === 'next' ? 'Install' : 'Jump'
        );
      })}
      {holdTiers.length === 0 && !shipInfo.shipyardError && <Note tone="ok">✅ Cargo holds fully upgraded</Note>}

      {/* Combat capacity upgrades (#972) — permanently raise the maxima. Munitions refill up to these caps. */}
      {combat.map(({ stat, icon, title, unitLabel }) => {
        const group = shipInfo?.combatTiers?.[stat];
        if (!group) return null;
        const currentMax = (shipInfo?.baseStats?.[stat] || 0) + (shipInfo?.upgrades?.[stat] || 0);
        const tiers: Array<Tier & { gain: number }> = group.tiers || [];
        const allPurchased = tiers.every((t) => t.status === 'purchased');
        return (
          <React.Fragment key={stat}>
            <PanelSection title={`${icon} ${title} · max ${currentMax} ${unitLabel}`} />
            {tiers.map((tier) => {
              const actionable = tier.status === 'next' || tier.status === 'locked';
              return tierRow(
                `${stat}-${tier.tier}`,
                tier,
                tier.gain,
                unitLabel,
                actionable
                  ? () =>
                      installThrough(
                        stat,
                        tiers,
                        tier,
                        unitLabel,
                        `Max ${unitLabel} capacity +${tiers.filter((t) => t.status !== 'purchased' && t.tier <= tier.tier).reduce((n, t) => n + t.gain, 0)}!`
                      )
                  : undefined,
                tier.status === 'next' ? 'Install' : 'Jump'
              );
            })}
            {allPurchased && <Note tone="ok">✅ {title} fully upgraded</Note>}
          </React.Fragment>
        );
      })}
    </Panel>
  );
};
