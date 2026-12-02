import React, { useState, useCallback } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator,
} from 'react-native';
import { corpsGetPooledShips, corpsDonateShip, corpsClaimShip, shipListOwned } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';

interface PooledShip {
  poolId: string; name: string; className: string; tier: number;
  shields: number; fighters: number; torps: number; holds: number; donorName: string;
}
interface OwnShip { id: string; name: string; className: string; tier: number; active: boolean; }

/**
 * Corp ship pool (#899). Donate an inactive ship to the corp pool, or claim one
 * (ownership transfers to you). Shown at a corp Starbase; the backend enforces
 * co-location + membership. Mirrors PlanetListCard's expandable layout/palette.
 */
export const CorpShipPoolCard: React.FC<{ planetId: string }> = ({ planetId }) => {
  const { toast, confirm } = useToast();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [pool, setPool] = useState<PooledShip[]>([]);
  const [ownInactive, setOwnInactive] = useState<OwnShip[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [poolResp, ownResp] = await Promise.all([corpsGetPooledShips({ planetId }), shipListOwned()]);
      if (poolResp?.ok) setPool(poolResp.data?.ships || []);
      if (ownResp?.ok) setOwnInactive((ownResp.data?.ships || []).filter((s: OwnShip) => !s.active));
    } catch { /* non-critical */ }
    setLoading(false);
  }, [planetId]);

  const toggle = () => { const n = !expanded; setExpanded(n); if (n) load(); };

  const claim = async (poolId: string) => {
    setBusy(poolId);
    try {
      const resp = await corpsClaimShip({ poolId, planetId });
      if (resp?.ok) { toast.success('Ship Claimed', 'Added to your hangar (switch to it at a storage point).'); await load(); }
      else { toast.error('Claim Failed', resp?.message || 'Could not claim ship'); }
    } catch (e: any) { toast.error('Error', e?.message || 'Claim failed'); }
    setBusy(null);
  };

  const donate = async (ship: OwnShip) => {
    // v1 guide: "Any cargo aboard is deleted, so empty it first."
    confirm({
      title: 'Donate Ship',
      message: `Donate ${ship.name} to the corp pool?\n\nThe hull, upgrades, drives, and StarNav are preserved — but ANY CARGO ABOARD IS DELETED. Empty it first if it matters.\n\nAny corp member can then claim it at this starbase.`,
      confirmText: 'Donate',
      onConfirm: async () => {
        setBusy(ship.id);
        try {
          const resp = await corpsDonateShip({ shipId: ship.id, planetId });
          if (resp?.ok) { toast.success('Ship Donated', 'Added to the corp pool for any member to claim.'); await load(); }
          else { toast.error('Donate Failed', resp?.message || 'Could not donate ship'); }
        } catch (e: any) { toast.error('Error', e?.message || 'Donate failed'); }
        setBusy(null);
      },
    });
  };

  return (
    <View style={styles.card}>
      <TouchableOpacity onPress={toggle} activeOpacity={0.7}>
        <View style={styles.header}>
          <Text style={styles.title}>🛰️ Corp Ship Pool</Text>
          <Text style={styles.chevron}>{expanded ? '▲' : '▼'}</Text>
        </View>
      </TouchableOpacity>

      {expanded && (
        <View style={styles.body}>
          {loading ? (
            <ActivityIndicator size="small" color="#64ffda" style={{ paddingVertical: 12 }} />
          ) : (
            <>
              <Text style={styles.sub}>Available to claim</Text>
              {pool.length === 0 ? (
                <Text style={styles.empty}>No ships in the pool. Donate one below.</Text>
              ) : pool.map((s) => (
                <View key={s.poolId} style={styles.row}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.shipName}>{s.name}</Text>
                    <Text style={styles.detail}>{s.className} · T{s.tier} · 🛡{s.shields} ⚔️{s.fighters} 🚀{s.torps} 📦{s.holds}</Text>
                    <Text style={styles.detail}>from {s.donorName}</Text>
                  </View>
                  <TouchableOpacity style={[styles.btn, busy === s.poolId && styles.btnDisabled]} onPress={() => claim(s.poolId)} disabled={!!busy}>
                    {busy === s.poolId ? <ActivityIndicator size="small" color="#0a0e27" /> : <Text style={styles.btnText}>Claim</Text>}
                  </TouchableOpacity>
                </View>
              ))}

              <Text style={[styles.sub, { marginTop: 12 }]}>Donate a stored ship</Text>
              {ownInactive.length === 0 ? (
                <Text style={styles.empty}>No stored ships to donate. (Active ship can't be donated.)</Text>
              ) : ownInactive.map((s) => (
                <View key={s.id} style={styles.row}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.shipName}>{s.name}</Text>
                    <Text style={styles.detail}>{s.className} · Tier {s.tier}</Text>
                  </View>
                  <TouchableOpacity style={[styles.btnOutline, busy === s.id && styles.btnDisabled]} onPress={() => donate(s)} disabled={!!busy}>
                    {busy === s.id ? <ActivityIndicator size="small" color="#64ffda" /> : <Text style={styles.btnOutlineText}>Donate</Text>}
                  </TouchableOpacity>
                </View>
              ))}
              <TouchableOpacity style={styles.refresh} onPress={load}><Text style={styles.refreshText}>↻ Refresh</Text></TouchableOpacity>
            </>
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  card: { backgroundColor: 'rgba(22, 33, 62, 0.5)', borderRadius: 12, padding: 16, marginBottom: 16, borderWidth: 1, borderColor: 'rgba(30, 42, 74, 0.5)' },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { color: '#ccd6f6', fontSize: 16, fontWeight: 'bold' },
  chevron: { color: '#64ffda', fontSize: 12 },
  body: { marginTop: 12, borderTopWidth: 1, borderTopColor: 'rgba(30, 42, 74, 0.5)', paddingTop: 12 },
  sub: { color: '#8892b0', fontSize: 12, fontWeight: 'bold', textTransform: 'uppercase', marginBottom: 6 },
  empty: { color: '#8892b0', fontSize: 13, paddingVertical: 6 },
  row: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(10, 25, 47, 0.5)', borderRadius: 8, padding: 10, marginBottom: 6, borderWidth: 1, borderColor: 'rgba(30, 42, 74, 0.5)', gap: 8 },
  shipName: { color: '#ccd6f6', fontSize: 14, fontWeight: 'bold' },
  detail: { color: '#8892b0', fontSize: 12, marginTop: 2 },
  btn: { backgroundColor: '#64ffda', borderRadius: 8, paddingHorizontal: 14, paddingVertical: 6 },
  btnText: { color: '#0a0e27', fontSize: 13, fontWeight: 'bold' },
  btnOutline: { borderWidth: 1, borderColor: '#64ffda', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
  btnOutlineText: { color: '#64ffda', fontSize: 13, fontWeight: 'bold' },
  btnDisabled: { opacity: 0.4 },
  refresh: { alignSelf: 'center', paddingVertical: 6, paddingHorizontal: 16 },
  refreshText: { color: '#64ffda', fontSize: 13 },
});

export default CorpShipPoolCard;
