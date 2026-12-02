// registry key: nav.beacons (3.0 E2, #508) — collapsible, default open, hideable later (E8).
import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { navRemoveBeacon, navWarp } from '../../../services/actions';
import { useCutscene } from '../../contexts/CutsceneContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING } from '../../theme';
import { Panel, PanelSection, Row } from '../ui';

export interface PlayerBeacon {
  id: string;
  sectorId: string;
  sectorNumber?: number | null;
  name: string;
  deployedAt: string;
  territory: string;
  type: string;
  poisCount: number;
}

export interface SectorBeacon {
  id: string;
  ownerName: string;
  sectorId: string;
  sectorNumber: number | null;
  name: string;
}

export interface BeaconsPanelProps {
  playerBeacons: PlayerBeacon[];
  sectorBeacons: SectorBeacon[];
  currentSectorId: string | undefined;
  warpInstalled: boolean;
  /** Beacon list changed (destroyed / recalled) — reload beacons (+ screen when turns moved). */
  onBeaconsChanged: (spentTurns: boolean) => void;
  /** A warp to a beacon resolved — the screen refreshes and surfaces the arrival report. */
  onWarped: (data: any) => void;
}

const sectorNumOf = (b: { sectorNumber?: number | null; sectorId: string }) => b.sectorNumber || b.sectorId.split('-').pop();

/**
 * Beacons — your deployed beacons (warp / recall) and foreign beacons in THIS
 * sector (destroy). Deploying stays on the Ship Bridge (E6 revisits).
 */
export const BeaconsPanel: React.FC<BeaconsPanelProps> = ({ playerBeacons, sectorBeacons, currentSectorId, warpInstalled, onBeaconsChanged, onWarped }) => {
  const { toast, confirm } = useToast();
  const { playCutscene } = useCutscene();
  const [warpingToBeaconId, setWarpingToBeaconId] = useState<string | null>(null);

  if (playerBeacons.length === 0 && sectorBeacons.length === 0) return null;

  const destroyForeign = (b: SectorBeacon) =>
    confirm({
      title: 'Destroy Beacon',
      message: `Destroy ${b.ownerName}'s beacon "${b.name}"?\n\nThis costs 1 turn, and the galaxy feed will name you for it.`,
      confirmText: 'Destroy',
      destructive: true,
      onConfirm: async () => {
        try {
          const res = await navRemoveBeacon({ beaconId: b.id });
          if (res.ok) {
            toast.success(
              'Beacon Destroyed',
              `${b.ownerName}'s beacon is gone — 1 turn spent${res.data?.turnsRemaining != null ? `, ${res.data.turnsRemaining} left` : ''}.`
            );
            onBeaconsChanged(true);
          } else {
            toast.error('Error', res.message || 'Failed to destroy beacon');
          }
        } catch (err) {
          toast.error('Error', 'Failed to destroy beacon');
        }
      },
    });

  const warpTo = (beacon: PlayerBeacon) =>
    confirm({
      title: 'Warp to Beacon',
      message: `Warp to beacon "${beacon.name}" in sector ${sectorNumOf(beacon)}? This uses turns based on distance.`,
      confirmText: 'Warp',
      onConfirm: async () => {
        try {
          setWarpingToBeaconId(beacon.id);
          // Travel cut scene (issue #827): same warp scene as WarpPanel
          const warpCall = navWarp({ destinationSectorId: beacon.sectorId, source: 'legacy' });
          await playCutscene('warp', {
            captionCtx: { dest: String(sectorNumOf(beacon) || '?') },
            awaitFn: () => warpCall,
          });
          const response = await warpCall;
          if (response.ok) {
            const { distance, turnCost, interrupted, hopsCompleted, totalHops } = response.data;
            const ambushed = (response.data as any).npcCombatResult;
            if (interrupted) {
              toast.warning('Warp Interrupted', `Warp interrupted after ${hopsCompleted}/${totalHops} hops!${ambushed ? ' Ambushed!' : ''}`);
            } else {
              toast.success('Warp Complete', `Warped to beacon "${beacon.name}" — ${distance} sectors (${turnCost} turns).`);
            }
            onWarped(response.data);
          } else {
            toast.error('Warp Failed', response.message || 'Unable to warp to beacon sector');
          }
        } catch (err) {
          toast.error('Warp Failed', 'Unable to warp to beacon sector');
        } finally {
          setWarpingToBeaconId(null);
        }
      },
    });

  const recall = (beacon: PlayerBeacon) =>
    confirm({
      title: 'Recall Beacon',
      message: `Recall your beacon "${beacon.name}" from sector ${sectorNumOf(beacon)}? This is free and returns the beacon to your inventory.`,
      confirmText: 'Recall',
      onConfirm: async () => {
        try {
          const res = await navRemoveBeacon({ beaconId: beacon.id });
          if (res.ok) {
            toast.success('Beacon Recalled', `Your beacon "${beacon.name}" has been recalled.`);
            onBeaconsChanged(false);
          } else {
            toast.error('Error', res.data?.message || res.message || 'Failed to recall beacon');
          }
        } catch (err) {
          toast.error('Error', 'Failed to recall beacon');
        }
      },
    });

  return (
    <Panel title="Beacons" emoji="📡" value={playerBeacons.length + sectorBeacons.length} collapsible storageKey="nav.beacons">
      {sectorBeacons.length > 0 && (
        <>
          <PanelSection title="Foreign beacons in this sector" />
          {sectorBeacons.map((b) => (
            <Row
              key={b.id}
              pill="📡"
              pillTone="gold"
              title={b.name}
              detail={`by ${b.ownerName} · destroy costs 1 turn`}
              action={{ label: '💥 Destroy', onPress: () => destroyForeign(b), tone: 'danger' }}
            />
          ))}
        </>
      )}

      {playerBeacons.length > 0 && sectorBeacons.length > 0 && <PanelSection title="Your beacons" />}
      {playerBeacons.map((beacon) => {
        const canWarp = warpInstalled && beacon.sectorId !== currentSectorId;
        const busy = warpingToBeaconId === beacon.id;
        return (
          <Row
            key={beacon.id}
            pill={`S${sectorNumOf(beacon)}`}
            pillTone="teal"
            title={beacon.name}
            detail={`${beacon.territory} · ${beacon.type} · ${beacon.poisCount} POI${beacon.poisCount !== 1 ? 's' : ''} · recall is free`}
            value={
              canWarp ? (
                <TouchableOpacity onPress={() => recall(beacon)} disabled={busy} accessibilityRole="button" accessibilityLabel="Recall beacon" hitSlop={{ top: 8, bottom: 8 }}>
                  <Text style={styles.link}>Recall</Text>
                </TouchableOpacity>
              ) : undefined
            }
            action={
              canWarp
                ? { label: busy ? 'Warping…' : 'Warp', onPress: () => warpTo(beacon), disabled: busy }
                : { label: 'Recall', onPress: () => recall(beacon), tone: 'ghost' }
            }
          />
        );
      })}
    </Panel>
  );
};

const styles = StyleSheet.create({
  link: { color: COLORS.TEXT_SECONDARY, fontSize: 12, fontWeight: '600', marginLeft: SPACING.SM },
});
