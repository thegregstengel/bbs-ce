import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, StyleProp, ViewStyle } from 'react-native';
import { myPortStakes } from '../../services/actions';
import { COLORS, SPACING, TEXT } from '../theme';
import { Collapsible, EmptyState, Row, useCollapsed } from './ui';

interface MyStake {
  portId: string;
  portName: string;
  sectorNumber: number;
  heldBy: string | null;
  price: number;
  levyShare: number;
  dividendsEarned: number;
  dividendPerDay: number;
}

const cr = (n: number) => `${Math.round(n || 0).toLocaleString()} cr`;

/**
 * "My Stakes" (W2 #364) — the lawful captain's silent-partner stakes and
 * what each has paid. A Collapsible section inside Ship › Stats › Holdings,
 * right under My Planets; refreshed on every expand.
 */
export const PortStakeListCard: React.FC<{ style?: StyleProp<ViewStyle>; onCount?: (count: number) => void }> = ({ style, onCount }) => {
  const [collapsed, setCollapsed] = useCollapsed('ship.holdings.stakes', true);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<{ stakes: MyStake[]; totalDividends: number; totalInvested: number; max: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const r = await myPortStakes();
    if (r?.ok) {
      setData(r.data);
      onCount?.(r.data?.stakes?.length ?? 0);
    } else setError(r?.message || 'Failed to load stakes');
    setLoading(false);
  }, [onCount]);

  useEffect(() => {
    if (!collapsed) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed]);

  const summary = !data ? 'Tap to view' : `${data.stakes.length} of ${data.max} · ${cr(data.totalDividends)} earned`;

  return (
    <View style={style}>
      <Collapsible
        header={
          <View style={styles.header}>
            <Text style={styles.title}>🤝 My Stakes</Text>
            <Text style={styles.summary}>{summary}</Text>
          </View>
        }
        collapsed={collapsed}
        onToggle={setCollapsed}
        accessibilityLabel={`My Stakes — ${collapsed ? 'expand' : 'collapse'}`}
      >
        {loading ? (
          <ActivityIndicator size="small" color={COLORS.TEAL} style={styles.loader} />
        ) : error ? (
          <Row title={error} detail="Tap to retry" onPress={load} />
        ) : !data || data.stakes.length === 0 ? (
          <EmptyState text="No port stakes yet. Lawful captains can buy in as a silent partner at any ordinary port — dock and look for “Buy a Stake”." />
        ) : (
          <>
            {data.stakes.map((s) => (
              <Row
                key={s.portId}
                pill={`S${s.sectorNumber}`}
                pillTone="teal"
                title={s.portName}
                detail={
                  `💰 ${cr(s.dividendsEarned)} earned · ~${cr(s.dividendPerDay)}/day · ${Math.round(s.levyShare * 1000) / 10}% of the levy\n` +
                  `Staked ${cr(s.price)} · ${s.heldBy ? `held by ${s.heldBy}` : 'neutral port'}`
                }
              />
            ))}
            <Text style={styles.footer}>
              Invested {cr(data.totalInvested)} · earned {cr(data.totalDividends)}. A pirate capture or a raze wipes a stake.
            </Text>
            <Row title="↻ Refresh" onPress={load} muted />
          </>
        )}
      </Collapsible>
    </View>
  );
};

const styles = StyleSheet.create({
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 },
  title: { ...TEXT.ROW_TITLE },
  summary: { ...TEXT.ROW_DETAIL, marginLeft: SPACING.SM },
  loader: { paddingVertical: SPACING.MD },
  footer: { ...TEXT.DIM, marginTop: SPACING.XS },
});

export default PortStakeListCard;
