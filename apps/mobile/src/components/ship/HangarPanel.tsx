import React, { useState, useCallback, useEffect } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator,
} from 'react-native';
import { luxuryCatalog, shipListOwned, shipSwitchActive, shipSell } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';

interface OwnedShip {
  id: string;
  name: string;
  classKey: string;
  className: string;
  tier: number;
  active: boolean;
  status: string;
  shields: number;
  fighters: number;
  torps: number;
  holds: number;
  /** Credits paid at purchase; null/undefined on ships predating the column (v2.0.4) — rendered as "Paid —". */
  purchasePrice?: number | null;
  currentValue: number;
}

interface HangarPanelProps {
  /** Hide the Sell action (e.g. at a Starbase, where selling isn't allowed — Starport only). */
  allowSell?: boolean;
  /** Called after a successful switch/sell so the parent can refresh its own ship state. */
  onChange?: () => void;
  /**
   * #380 hull-swap bay: at a starbase the captain OWNS, offer "Switch + cargo"
   * when the bay is bought (the server re-checks both).
   */
  offerCargoMove?: boolean;
}

/**
 * Hangar contents (#900, Epic #879) — the player's owned ships with switch/sell
 * actions. Always-expanded, self-loading panel extracted from the old
 * ShipGarageCard so it can live as a visitable "place" in the Starport modal
 * and inline in the Starbase section, instead of being buried in the Ship tab.
 * Ship swaps are gated server-side to a Starport or owned/corp Starbase.
 */
export const HangarPanel: React.FC<HangarPanelProps> = ({ allowSell = true, onChange, offerCargoMove = false }) => {
  const { toast, confirm } = useToast();
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [selling, setSelling] = useState<string | null>(null);
  const [ships, setShips] = useState<OwnedShip[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await shipListOwned();
      if (resp?.ok) {
        setShips(resp.data?.ships || []);
        setLoaded(true);
      } else {
        setError(resp?.message || 'Failed to load ships');
      }
    } catch (e) {
      setError('Failed to load ships');
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  // #380: does this captain own the hull-swap bay? (Only asked where it can apply.)
  const [hasBay, setHasBay] = useState(false);
  useEffect(() => {
    if (!offerCargoMove) return;
    luxuryCatalog().then((r) => {
      const bay = r?.ok ? (r.data?.items ?? []).find((i: any) => i.key === 'hull_swap_bay') : null;
      setHasBay(!!bay?.owned?.active);
    });
  }, [offerCargoMove]);

  const handleSwitch = async (shipId: string, moveCargo = false) => {
    setSwitching(shipId);
    try {
      const resp = await shipSwitchActive({ shipId, moveCargo });
      if (resp?.ok) {
        const moved = resp.data?.cargoMovedUnits;
        toast.success(
          'Ship Switched',
          moveCargo && moved != null ? `Active ship updated — the bay moved ${moved} units of cargo across.` : 'Active ship updated.'
        );
        await load();
        onChange?.();
      } else {
        toast.error('Switch Failed', resp?.message || 'Could not switch ship');
      }
    } catch (e: any) {
      toast.error('Error', e?.message || 'Switch failed');
    }
    setSwitching(null);
  };

  const handleSell = (ship: OwnedShip) => {
    confirm({
      title: 'Sell Ship',
      message: `Sell ${ship.name} for ${ship.currentValue.toLocaleString()} credits? You must be at a starport. This can't be undone.`,
      confirmText: 'Sell',
      onConfirm: async () => {
        setSelling(ship.id);
        try {
          const resp = await shipSell({ shipId: ship.id });
          if (resp?.ok) {
            toast.success('Ship Sold', `Received ${(resp.data?.saleValue || 0).toLocaleString()} credits.`);
            await load();
            onChange?.();
          } else {
            toast.error('Sell Failed', resp?.message || 'Could not sell ship');
          }
        } catch (e: any) {
          toast.error('Error', e?.message || 'Sell failed');
        }
        setSelling(null);
      },
    });
  };

  if (loading && !loaded) {
    return <ActivityIndicator size="small" color="#64ffda" style={styles.loader} />;
  }
  if (error) {
    return (
      <TouchableOpacity onPress={load}>
        <Text style={styles.errorText}>{error} — tap to retry</Text>
      </TouchableOpacity>
    );
  }
  if (ships.length === 0) {
    return <Text style={styles.emptyText}>You don’t own any ships yet.</Text>;
  }

  return (
    <View>
      {ships.map((s) => (
        <View key={s.id} style={styles.shipRow}>
          <View style={styles.shipRowTop}>
            <Text style={styles.shipName}>{s.name}</Text>
            {s.active ? (
              <View style={styles.activeBadge}>
                <Text style={styles.activeBadgeText}>ACTIVE</Text>
              </View>
            ) : (
              <View style={styles.rowActions}>
                <TouchableOpacity
                  style={[styles.switchBtn, (!!switching || !!selling) && styles.switchBtnDisabled]}
                  onPress={() => handleSwitch(s.id)}
                  disabled={!!switching || !!selling}
                >
                  {switching === s.id ? (
                    <ActivityIndicator size="small" color="#0a0e27" />
                  ) : (
                    <Text style={styles.switchBtnText}>Switch</Text>
                  )}
                </TouchableOpacity>
                {offerCargoMove && hasBay && (
                  <TouchableOpacity
                    style={[styles.switchBtn, (!!switching || !!selling) && styles.switchBtnDisabled]}
                    onPress={() => handleSwitch(s.id, true)}
                    disabled={!!switching || !!selling}
                  >
                    <Text style={styles.switchBtnText}>Switch + cargo</Text>
                  </TouchableOpacity>
                )}
                {allowSell && (
                  <TouchableOpacity
                    style={[styles.sellBtn, (!!switching || !!selling) && styles.switchBtnDisabled]}
                    onPress={() => handleSell(s)}
                    disabled={!!switching || !!selling}
                  >
                    {selling === s.id ? (
                      <ActivityIndicator size="small" color="#ff6b6b" />
                    ) : (
                      <Text style={styles.sellBtnText}>Sell</Text>
                    )}
                  </TouchableOpacity>
                )}
              </View>
            )}
          </View>
          <Text style={styles.shipDetail}>
            {s.className} · Tier {s.tier}{s.status === 'DISABLED' ? '  ⚠️ Disabled' : ''}
          </Text>
          <Text style={styles.shipDetail}>
            🛡 {s.shields}   ⚔️ {s.fighters}   🚀 {s.torps}   📦 {s.holds}
          </Text>
          <Text style={styles.shipValue}>
            Paid {s.purchasePrice != null ? `${s.purchasePrice.toLocaleString()} cr` : '—'} · Value {s.currentValue.toLocaleString()} cr
          </Text>
        </View>
      ))}
      <TouchableOpacity style={styles.refreshBtn} onPress={load}>
        <Text style={styles.refreshBtnText}>↻ Refresh</Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  loader: { paddingVertical: 12 },
  errorText: { color: '#ff6b6b', fontSize: 13, textAlign: 'center', paddingVertical: 8 },
  emptyText: { color: '#8892b0', fontSize: 13, textAlign: 'center', paddingVertical: 8 },
  shipRow: {
    backgroundColor: 'rgba(10, 25, 47, 0.5)',
    borderRadius: 8,
    padding: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: 'rgba(30, 42, 74, 0.5)',
  },
  shipRowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  shipName: { color: '#ccd6f6', fontSize: 14, fontWeight: 'bold', flex: 1, minWidth: 0 },
  shipDetail: { color: '#8892b0', fontSize: 12, marginTop: 2 },
  shipValue: { color: '#64ffda', fontSize: 12, marginTop: 4 },
  activeBadge: {
    borderWidth: 1,
    borderColor: '#64ffda',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 2,
  },
  activeBadgeText: { color: '#64ffda', fontSize: 11, fontWeight: 'bold' },
  switchBtn: {
    backgroundColor: '#64ffda',
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  switchBtnDisabled: { opacity: 0.4 },
  switchBtnText: { color: '#0a0e27', fontSize: 13, fontWeight: 'bold' },
  rowActions: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, flexWrap: 'wrap', justifyContent: 'flex-end' },
  sellBtn: {
    borderWidth: 1,
    borderColor: '#ff6b6b',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  sellBtnText: { color: '#ff6b6b', fontSize: 13, fontWeight: 'bold' },
  refreshBtn: { alignSelf: 'center', paddingVertical: 6, paddingHorizontal: 16 },
  refreshBtnText: { color: '#64ffda', fontSize: 13 },
});

export default HangarPanel;
