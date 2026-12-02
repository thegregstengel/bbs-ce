// registry key: port.bonds (3.0 E2) — economy accent, collapsible.
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity, ActivityIndicator } from 'react-native';
import { bankBonds, bankBondQuote, bankBuyBond, bankRedeemBond } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel, PanelSection, Row } from '../ui';

interface Projection {
  low: number;
  high: number;
}

interface Bond {
  id: string;
  principal: number;
  yieldCapBps: number;
  status: 'active' | 'matured' | 'redeemed' | 'season_settled' | 'forfeited' | string;
  purchasedAt: string;
  maturesAt: string;
  settledAt: string | null;
  yieldPaid: number;
  principalReturned: number;
  feePaid: number;
  projected: Projection | null;
  earlyReturn: { fee: number; returned: number } | null;
}

interface BondsView {
  enabled: boolean;
  termHours: number;
  yieldCapBps: number;
  minPrincipal: number;
  maxPrincipalPerPlayer: number;
  maxActivePerPlayer: number;
  earlyRedemptionFeeBps: number;
  pool: { balance: number; outstandingPrincipal: number; outstandingBonds: number };
  active: { count: number; principal: number };
  bonds: Bond[];
}

interface Quote {
  principal: number;
  projected: Projection;
  maturesAt: string;
  block: string | null;
  blockReason: string | null;
}

const cr = (n: number) => `${Math.round(n || 0).toLocaleString()} cr`;
const pct = (bps: number) => `${(bps / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
const range = (p: Projection) => (p.low === p.high ? cr(p.high) : `${cr(p.low)} – ${cr(p.high)}`);

function timeLeft(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'matures at the next tick';
  const h = Math.floor(ms / 3_600_000);
  if (h >= 48) return `matures in ${Math.floor(h / 24)}d ${h % 24}h`;
  if (h >= 1) return `matures in ${h}h`;
  return `matures in ${Math.max(1, Math.floor(ms / 60_000))}m`;
}

const STATUS_LABEL: Record<string, string> = {
  matured: 'Matured',
  redeemed: 'Cashed in early',
  season_settled: 'Settled at season end',
  forfeited: 'Forfeited',
};

/**
 * Bank bonds (W3 #382) on the Banking screen: lock bank credits for a term,
 * get them back plus a yield paid ONLY from the bank's pool (fed by a slice
 * of port fees, provisions, merc wages and fines — the bank never mints).
 * Yield is shown as a RANGE: the low end is today's share of the pool, the
 * high end is the cap.
 */
export const BondsCard: React.FC<{ onBankChanged?: () => void }> = ({ onBankChanged }) => {
  const { toast, confirm } = useToast();
  const [view, setView] = useState<BondsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await bankBonds();
    if (r?.ok) {
      setView(r.data as BondsView);
      setError(null);
    } else setError(r?.message || 'Failed to load bonds');
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Debounced quote as the captain types an amount.
  useEffect(() => {
    const n = parseInt(amount, 10);
    if (!n || n <= 0) {
      setQuote(null);
      return;
    }
    const t = setTimeout(async () => {
      const r = await bankBondQuote({ amount: n });
      if (r?.ok) setQuote(r.data as Quote);
    }, 300);
    return () => clearTimeout(t);
  }, [amount]);

  const buy = () => {
    const n = parseInt(amount, 10);
    if (!n || !quote || quote.block) return;
    confirm({
      title: 'Buy a bond',
      message:
        `Lock ${cr(n)} from your bank for ${Math.round((view?.termHours ?? 168) / 24)} days.\n\n` +
        `Projected yield: ${range(quote.projected)}. Paid from the bank's pool — not guaranteed. ` +
        `Cashing in early costs ${pct(view?.earlyRedemptionFeeBps ?? 0)} and forfeits the yield.`,
      confirmText: 'Buy bond',
      onConfirm: async () => {
        setBusy('buy');
        const r = await bankBuyBond({ amount: n });
        setBusy(null);
        if (r?.ok) {
          toast.success('Bond bought', r.message);
          setAmount('');
          setQuote(null);
          onBankChanged?.();
          load();
        } else toast.error('Bond refused', r?.message || 'Could not buy the bond');
      },
    });
  };

  const redeem = (bond: Bond) => {
    if (!bond.earlyReturn) return;
    confirm({
      title: 'Cash in early?',
      message: `You get ${cr(bond.earlyReturn.returned)} back (fee ${cr(bond.earlyReturn.fee)}) and forfeit the yield. Wait for maturity to collect principal plus yield.`,
      confirmText: 'Cash in',
      destructive: true,
      onConfirm: async () => {
        setBusy(bond.id);
        const r = await bankRedeemBond({ bondId: bond.id });
        setBusy(null);
        if (r?.ok) {
          toast.success('Bond cashed in', r.message);
          onBankChanged?.();
          load();
        } else toast.error('Redemption failed', r?.message || 'Could not redeem');
      },
    });
  };

  if (!view) {
    return (
      <Panel title="Bonds" emoji="📜" accent="economy">
        {error ? <Text style={styles.error}>{error}</Text> : <ActivityIndicator color={COLORS.TEAL} />}
      </Panel>
    );
  }

  const active = view.bonds.filter((b) => b.status === 'active');
  const settled = view.bonds.filter((b) => b.status !== 'active').slice(0, 5);

  return (
    <Panel
      title="Bonds"
      emoji="📜"
      accent="economy"
      value={`${view.active.count}/${view.maxActivePerPlayer}`}
      subtitle={`Lock bank credits for ${Math.round(view.termHours / 24)} days. Principal back exactly, plus up to ${pct(view.yieldCapBps)} paid from the bank's pool — fed by port fees, provisions, merc wages and fines. When the pool is thin, bondholders share what's there.`}
      collapsible
      storageKey="port.bonds"
    >
      <Row title="Pool" value={cr(view.pool.balance)} />
      <Row title="All bonds out" value={cr(view.pool.outstandingPrincipal)} />

      {view.enabled ? (
        <>
          <View style={styles.inputGroup}>
            <TextInput
              style={styles.amountInput}
              placeholder={`Amount (min ${view.minPrincipal.toLocaleString()})`}
              placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
              value={amount}
              onChangeText={setAmount}
              keyboardType="numeric"
              editable={busy !== 'buy'}
            />
            <TouchableOpacity
              style={[styles.buyButton, (!quote || !!quote.block || busy === 'buy') && styles.disabled]}
              onPress={buy}
              disabled={!quote || !!quote.block || busy === 'buy'}
              accessibilityRole="button"
            >
              <Text style={styles.buyButtonText}>{busy === 'buy' ? '...' : 'Buy'}</Text>
            </TouchableOpacity>
          </View>
          {quote && (
            <Text style={quote.block ? styles.error : styles.quote}>
              {quote.block ? quote.blockReason : `Projected yield ${range(quote.projected)} · ${timeLeft(quote.maturesAt)}`}
            </Text>
          )}
        </>
      ) : (
        <Text style={styles.desc}>The bank isn't selling new bonds right now.</Text>
      )}

      {active.length > 0 && <PanelSection title="Active" />}
      {active.map((b) => (
        <Row
          key={b.id}
          title={cr(b.principal)}
          detail={`${b.projected ? `yield ${range(b.projected)}` : ''} · ${timeLeft(b.maturesAt)}`}
          action={{ label: busy === b.id ? '...' : 'Cash in', onPress: () => redeem(b), tone: 'ghost', disabled: busy === b.id }}
        />
      ))}

      {settled.length > 0 && <PanelSection title="Recent" />}
      {settled.map((b) => (
        <Row
          key={b.id}
          title={`${cr(b.principal)} · ${STATUS_LABEL[b.status] ?? b.status}`}
          detail={b.yieldPaid > 0 ? `+${cr(b.yieldPaid)} yield` : b.feePaid > 0 ? `${cr(b.feePaid)} fee` : 'no yield'}
          muted
        />
      ))}
    </Panel>
  );
};

const styles = StyleSheet.create({
  desc: { ...TEXT.ROW_DETAIL, marginTop: SPACING.SM },
  error: { ...TEXT.ROW_DETAIL, color: COLORS.RED, marginTop: 6 },
  quote: { ...TEXT.ROW_DETAIL, color: COLORS.TEAL, marginTop: 6 },
  inputGroup: { flexDirection: 'row', gap: SPACING.SM, marginTop: SPACING.SM },
  amountInput: {
    flex: 1,
    minWidth: 0,
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: COLORS.TEXT_PRIMARY,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    fontSize: 16,
  },
  buyButton: { backgroundColor: COLORS.TEAL, paddingHorizontal: 20, paddingVertical: 10, borderRadius: RADIUS.SM, minWidth: 80, alignItems: 'center', justifyContent: 'center' },
  buyButtonText: { ...TEXT.BUTTON },
  disabled: { opacity: 0.5 },
});
