import React, { useState } from 'react';
import { tradingPostRob } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Note, Panel } from '../ui';
import type { TradingPostModel } from './tradingPostModel';
import type { PlanetPanelProps } from './types';

/**
 * Trading Post — visitor view (3.0 E4, registry key `planet.tp-info`). What a
 * non-manager sees: the post's level line, or "No Trading Post".
 */
export const TradingPostInfoPanel: React.FC<{ planet: PlanetPanelProps['planet']; tp: TradingPostModel }> = ({ planet, tp }) => (
  <Panel title="Trading Post" emoji="🏪" accent="economy" value={tp.hasPost ? `Level ${tp.level}` : undefined} panelKey="planet.tp-info">
    {tp.hasPost ? (
      <Note tone="body">
        {planet.tradingPostName ?? `${planet.name} Trading Post`} — Level {tp.level}. It sells the owner's stock into the regional market every tick, and the proceeds sit in the till.
      </Note>
    ) : (
      <Note tone="body">No Trading Post on this planet.</Note>
    )}
    {/* The shelves are a real shop (tradingPosts.shelf/buy) — say where. */}
    {tp.hasPost && tp.pg && <Note>🛒 Buy off its shelves from this sector's Ports tab — a post undercuts the local port.</Note>}
  </Panel>
);

/**
 * Rob the Till (3.0 E4, registry key `planet.tp-rob`, accent danger). v2.0.13:
 * posts are planet structures, so the working robbery lives here, where a
 * planetId exists. Costs no turns; takes a share of the accrued credits,
 * shoves alignment toward pirate, and puts a grudge bounty on your head. The
 * gate and the numbers are all server-supplied (tradingPostRobRules).
 */
export const TradingPostRobPanel: React.FC<PlanetPanelProps> = ({ planet, reloadPlanet }) => {
  const { refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [robbing, setRobbing] = useState(false);
  const rules = planet.tradingPostRobRules ?? null;
  if (!planet.tradingPostId || !rules) return null;

  const handleRobTradingPost = () => {
    if (!rules.canRob) return;
    confirm({
      title: 'Rob the Till',
      message:
        `Hold up ${planet.name}'s trading post?\n\n` +
        `You take ${Math.round(rules.share * 100)}% of whatever has accrued in the till.\n` +
        `Your alignment shifts ${rules.alignmentDelta} toward Pirate, and the Federation posts a grudge bounty on you.\n\n` +
        'The owner is told who did it.',
      confirmText: 'Rob It',
      destructive: true,
      onConfirm: async () => {
        setRobbing(true);
        try {
          const response = await tradingPostRob({ planetId: planet.id });
          if (response.ok) {
            toast.success('Till Emptied', `${(response.data?.loot ?? 0).toLocaleString()} cr taken — ${(response.data?.bounty ?? 0).toLocaleString()} cr bounty now on your head.`);
            await reloadPlanet();
            await refreshProfile();
          } else {
            toast.error('Robbery Failed', response.message || 'The stickup went nowhere.');
          }
        } catch (err: any) {
          toast.error('Error', err?.message || 'The stickup went nowhere.');
        }
        setRobbing(false);
      },
    });
  };

  return (
    <Panel title="Rob the Till" emoji="☠️" accent="danger" value={`${Math.round(rules.share * 100)}%`} panelKey="planet.tp-rob">
      <Note>
        Take {Math.round(rules.share * 100)}% of whatever has accrued. Costs no turns, shifts your alignment {rules.alignmentDelta} toward Pirate, and the Federation posts a grudge bounty on you. The owner is told who did it.
      </Note>
      {rules.canRob ? (
        <Button tone="danger" label={robbing ? 'Robbing…' : 'Rob the Till'} onPress={handleRobTradingPost} disabled={robbing} />
      ) : (
        <Note tone="body">🚫 {rules.blockedReason}</Note>
      )}
    </Panel>
  );
};
