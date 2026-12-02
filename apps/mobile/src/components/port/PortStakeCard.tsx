// registry key: port.stake (3.0 E2) — economy accent, collapsed unless you hold a stake, hideable (E8).
/**
 * Lawful port stake card (W2 #364) — "the silent partner". A lawful captain
 * docked at an ordinary port sees the stake price and the projected dividend
 * (their share of the port's 4h levy), and buys in. A captain who already
 * holds a stake here sees what it has paid. Pirate captains and pirate-held
 * ports see nothing — the card only renders for lawful captains or holders.
 *
 * Reads `capture.stakeQuote`; every number shown comes from the server.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useToast } from '../../contexts/ToastContext';
import { portBuyStake, portStakeQuote } from '../../../services/actions';
import { Panel, Row } from '../ui';

interface Props {
  portId: string;
  portName: string;
  refreshKey?: number;
  onChanged?: () => void;
}

const cr = (n: number) => `${Math.round(n).toLocaleString()} cr`;
const pct = (f: number) => `${Math.round(f * 1000) / 10}%`;

export const PortStakeCard: React.FC<Props> = ({ portId, portName, refreshKey, onChanged }) => {
  const { toast, confirm } = useToast();
  const [quote, setQuote] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await portStakeQuote({ portId });
    setQuote(r.ok ? r.data : null);
  }, [portId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  if (!quote) return null;

  if (quote.myStake) {
    const s = quote.myStake;
    return (
      <Panel
        title={`Your stake in ${portName}`}
        emoji="🤝"
        accent="economy"
        value={`≈ ${cr(s.dividendPerDay)}/day`}
        collapsible
        storageKey="port.stake"
        footer="If pirates capture this port or anyone razes it, the stake is lost."
      >
        <Row title={`${pct(s.levyShare)} of the levy`} detail={`about ${cr(s.dividendPerDay)} a day`} />
        <Row title={`Paid ${cr(s.dividendsEarned)} so far`} detail={`on a ${cr(s.price)} stake`} />
      </Panel>
    );
  }

  // Only lawful captains are offered a stake; the rest of the galaxy doesn't see the card.
  if (!quote.lawful || ['STAKES_OFF', 'PROTECTED', 'UNDERWORLD_PORT'].includes(quote.block)) return null;

  const buy = async () => {
    setBusy(true);
    try {
      const r = await portBuyStake({ portId });
      if (r.ok) {
        toast.success('Stake Bought', r.message ?? '');
        onChanged?.();
      } else {
        toast.error('Stake', r.message ?? 'Failed');
      }
    } finally {
      setBusy(false);
      load();
    }
  };

  return (
    <Panel
      title="Buy a Stake"
      emoji="🤝"
      accent="economy"
      value={cr(quote.price)}
      subtitle={`${quote.stakes.count} of ${quote.stakes.max} stakes taken · you hold ${quote.myStakes.count} of ${quote.myStakes.max}`}
      collapsible
      storageKey="port.stake"
      defaultCollapsed
    >
      <Row
        title="Silent partner"
        detail={`${pct(quote.levyShare)} of this port's levy, about ${cr(quote.dividendPerDay)} a day (${cr(quote.dividendPerTick)} every 4h). No garrison, no upkeep.${quote.blockReason ? ` ⚠️ ${quote.blockReason}` : ''}`}
        action={{
          label: busy ? 'Working…' : 'Buy stake',
          disabled: busy || !!quote.block,
          onPress: () =>
            confirm({
              title: 'Buy a Stake',
              message:
                `Pay ${cr(quote.price)} for a stake in ${portName}?\n\n` +
                `It pays about ${cr(quote.dividendPerDay)} a day for the rest of the season.\n` +
                `If pirates capture the port or anyone razes it, the stake is lost — no refund.`,
              confirmText: 'Buy',
              onConfirm: buy,
            }),
        }}
      />
    </Panel>
  );
};
