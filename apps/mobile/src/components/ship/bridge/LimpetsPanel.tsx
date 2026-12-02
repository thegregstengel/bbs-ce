import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { limpetListTracked, limpetSelfDestruct, navDeployLimpet } from '../../../../services/actions';
import { useToast } from '../../../contexts/ToastContext';
import { COLORS, TEXT } from '../../../theme';
import { Collapsible, EmptyState, Panel, Row, useCollapsed } from '../../ui';
import { ActionButton, Hint, TextLink } from '../controls';

/**
 * Limpet Trackers — registry key `bridge.limpets` (3.0 E3, #509). Plant +
 * track (#963); detection/removal is a paid service at the TriStar
 * Shipyard, not an on-ship action. The deployed list (planted = waiting,
 * attached = tracking) folds inside, collapsible, and loads on expand.
 */
export interface LimpetsPanelProps {
  sectorId: string | null | undefined;
  limpetsAboard: number;
  onChanged: () => Promise<void> | void;
}

interface DeployedLimpets {
  planted: Array<{ limpetId: string; sectorNum: string; count: number }>;
  attached: Array<{ trackerId: string; targetGamerName: string; targetShipClass: string; lastKnownSectorNum: string; lastSeenAt: string | null }>;
  total: number;
  max: number;
}

export const LimpetsPanel: React.FC<LimpetsPanelProps> = ({ sectorId, limpetsAboard, onChanged }) => {
  const { toast, confirm } = useToast();
  const [deployed, setDeployed] = useState<DeployedLimpets | null>(null);
  const [collapsed, setCollapsed] = useCollapsed('bridge.limpets.deployed', true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [planting, setPlanting] = useState(false);
  const [destructing, setDestructing] = useState<string | null>(null);

  // Load the player's deployed limpets — planted (waiting) + attached (tracking) (#963).
  const load = async () => {
    setLoading(true);
    try {
      const res = await limpetListTracked();
      if (res?.ok && res.data?.ok) {
        setDeployed(res.data.data || { planted: [], attached: [], total: 0, max: 10 });
        setError(null);
      } else {
        // v2.0.7: same silent-catch fix as the mines list — error + retry.
        setError(res?.data?.message || res?.message || 'Failed to load trackers');
      }
    } catch (e) {
      setError('Failed to load trackers');
    }
    setLoading(false);
  };

  useEffect(() => {
    if (!collapsed) void load();
  }, [collapsed]);

  // Plant a Limpet Tracker in the current sector (#963).
  const handlePlant = async () => {
    if (!sectorId) {
      toast.error('Error', 'Unable to determine current sector');
      return;
    }
    setPlanting(true);
    try {
      const res = await navDeployLimpet({ sectorId });
      if (res.ok && res.data?.ok) {
        toast.success('Tracker Planted', 'It will latch onto the next enemy ship through this sector.');
        await onChanged();
        void load();
      } else {
        toast.error('Error', res.data?.message || res.message || 'Failed to plant tracker');
      }
    } catch (e: any) {
      toast.error('Error', e?.message || 'Failed to plant tracker');
    }
    setPlanting(false);
  };

  // Self-destruct one deployed limpet — frees a slot; consumed (no refund), no damage (#963).
  const handleDestruct = (target: { trackerId?: string; limpetId?: string }) => {
    const key = target.trackerId || target.limpetId || '';
    confirm({
      title: 'Self-Destruct Tracker',
      message: 'Destroy this limpet tracker? It frees a deployment slot, but the tracker is consumed — not returned to inventory. No damage is dealt to any ship.',
      confirmText: 'Destruct',
      onConfirm: async () => {
        setDestructing(key);
        try {
          const res = await limpetSelfDestruct(target);
          if (res?.ok && res.data?.ok) {
            toast.success('Tracker Destroyed', 'Deployment slot freed.');
            void load();
          } else {
            toast.error('Failed', res.data?.message || res?.message || 'Could not destroy tracker');
          }
        } catch (e: any) {
          toast.error('Error', e?.message || 'Destruct failed');
        }
        setDestructing(null);
      },
    });
  };

  return (
    <Panel title="Limpet Trackers" emoji="🛰️" value={`${limpetsAboard} aboard`} accent="info" collapsible storageKey="bridge.limpets">
      <Hint>Plant in a sector; latches onto the first enemy ship through and tracks where it goes.</Hint>
      {/* v1 buy-then-carry: planting consumes one tracker from inventory. */}
      {limpetsAboard > 0 ? (
        <ActionButton label={planting ? 'Planting…' : 'Plant Tracker'} onPress={() => void handlePlant()} disabled={planting} />
      ) : (
        <Hint>Buy at a starport's Supply shop</Hint>
      )}

      {/* Deployed trackers: planted (waiting) + attached (tracking) (#963) */}
      <Collapsible
        header={<Text style={styles.foldHeader}>Trackers you've deployed{deployed ? ` (${deployed.total}/${deployed.max})` : ''}</Text>}
        collapsed={collapsed}
        onToggle={setCollapsed}
        accessibilityLabel={`Trackers you've deployed — ${collapsed ? 'expand' : 'collapse'}`}
      >
        {loading ? (
          <Hint>Loading…</Hint>
        ) : error ? (
          <View>
            <Hint tone="danger">⚠️ {error}</Hint>
            <TextLink label="Retry" onPress={() => void load()} />
          </View>
        ) : !deployed || deployed.total === 0 ? (
          <EmptyState text="No trackers deployed. Plant one to start tracking." />
        ) : (
          <>
            {deployed.attached.map((t) => (
              <Row
                key={t.trackerId}
                title={`● ${t.targetGamerName} · ${t.targetShipClass}`}
                detail={`Tracking — last seen Sector ${t.lastKnownSectorNum}`}
                style={styles.attached}
                action={{ label: destructing === t.trackerId ? '…' : 'Destruct', tone: 'danger', onPress: () => handleDestruct({ trackerId: t.trackerId }), disabled: !!destructing }}
              />
            ))}
            {deployed.planted.map((p) => (
              <Row
                key={p.limpetId}
                title={`○ Sector ${p.sectorNum}`}
                detail={`Waiting — ${p.count} planted, not yet attached`}
                action={{ label: destructing === p.limpetId ? '…' : 'Destruct', tone: 'danger', onPress: () => handleDestruct({ limpetId: p.limpetId }), disabled: !!destructing }}
              />
            ))}
          </>
        )}
      </Collapsible>
    </Panel>
  );
};

const styles = StyleSheet.create({
  foldHeader: { ...TEXT.ROW_TITLE, paddingVertical: 6 },
  // Attached (tracking) rows get the teal edge; planted rows stay plain.
  attached: { borderLeftWidth: 2, borderLeftColor: COLORS.TEAL, paddingLeft: 8 },
});
