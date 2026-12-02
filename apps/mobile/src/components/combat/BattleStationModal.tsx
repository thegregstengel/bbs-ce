import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { fleetForm, fleetJoin, fleetLeave, fleetGetInfo, fleetCombatInitiate, combatInitiate } from '../../../services/actions';
import { CombatRecapModal, CombatRecapData, buildRecapData } from './CombatRecapModal';
import { DepletedDefensesBanner } from './DepletedDefensesBanner';
import { handleMissionNotifications } from '../../utils/missionNotifications';
import { useToast } from '../../contexts/ToastContext';
import { ACCENT, COLORS, TEXT } from '../../theme';
import { BottomSheet, EmptyState, Panel, Row } from '../ui';

interface Player {
  id: string;
  gamerName: string;
  shipClass: string;
  alignment: string;
  lastActive: any;
}

interface BattleStationModalProps {
  visible: boolean;
  onClose: () => void;
  currentSectorId: string;
  sectorFaction?: string | null;
  playersInSector: Player[];
  myShipStats?: { fighters: number; shields: number; torps: number; hull?: number; maxHull?: number } | null;
  onRefresh: () => void;
}

/** Battle Station (3.0 E2: onto BottomSheet) — pick a PvP target; fleet leaders strike as a fleet. */
export const BattleStationModal: React.FC<BattleStationModalProps> = ({
  visible,
  onClose,
  currentSectorId,
  sectorFaction,
  playersInSector,
  myShipStats,
  onRefresh
}) => {
  const { toast } = useToast();
  const [initiatingCombat, setInitiatingCombat] = useState(false);
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [recapData, setRecapData] = useState<CombatRecapData | null>(null);
  const [showRecap, setShowRecap] = useState(false);

  // Fleet (#442/#907)
  const [fleet, setFleet] = useState<any>(null);
  const [joinableFleets, setJoinableFleets] = useState<any[]>([]);
  const [canForm, setCanForm] = useState(false);
  const [fleetBusy, setFleetBusy] = useState(false);

  const loadFleet = useCallback(async () => {
    try {
      const resp = await fleetGetInfo();
      if (resp?.ok) {
        setFleet(resp.data?.fleet || null);
        setJoinableFleets(resp.data?.joinableFleets || []);
        setCanForm(!!resp.data?.canForm);
      }
    } catch { /* non-critical */ }
  }, []);

  useEffect(() => {
    if (visible) loadFleet();
  }, [visible, loadFleet]);

  const fleetAction = async (fn: () => Promise<any>, okMsg: string) => {
    setFleetBusy(true);
    try {
      const resp = await fn();
      if (resp?.ok) { toast.success('Fleet', okMsg); await loadFleet(); }
      else { toast.error('Fleet', resp?.message || 'Fleet action failed'); }
    } catch (e: any) {
      toast.error('Fleet', e?.message || 'Fleet action failed');
    } finally { setFleetBusy(false); }
  };

  const isFleetLeader = fleet?.isLeader === true;

  const handleInitiateCombat = async (target: Player) => {
    try {
      setInitiatingCombat(true);
      setSelectedTargetId(target.id);

      // As a fleet leader, attack as a fleet (#442); otherwise solo 1v1.
      if (isFleetLeader) {
        const response = await fleetCombatInitiate({ targetPlayerId: target.id, allowRetreat: true });
        if (response.ok) {
          const winner = response.data?.winner;
          const lootCr = response.data?.lootToCorp || 0;
          const cts = response.data?.cargoToStarbase || { fuel: 0, organics: 0, equipment: 0 };
          const cargoUnits = (cts.fuel || 0) + (cts.organics || 0) + (cts.equipment || 0);
          const haul = [
            lootCr > 0 ? `${lootCr.toLocaleString()} cr → corp bank` : '',
            cargoUnits > 0 ? `${cargoUnits} cargo → Starbase` : '',
          ].filter(Boolean).join(', ');
          const msg = winner === 'attacker'
            ? `Your fleet defeated ${target.gamerName}!${haul ? ` ${haul}.` : ''}`
            : winner === 'escape'
              ? `${target.gamerName} escaped your fleet.`
              : `Your fleet was defeated by ${target.gamerName}.`;
          toast.success('Fleet Combat', msg);
          onRefresh();
          await loadFleet();
        } else {
          toast.error('Combat Failed', response.message || 'Unable to initiate fleet combat');
        }
        return;
      }

      const response = await combatInitiate({
        targetPlayerId: target.id,
        allowRetreat: true
      });

      if (response.ok) {
        const result = response.data;
        const recap = buildRecapData(result, 'Your Ship', target.gamerName);
        setRecapData(recap);
        setShowRecap(true);
        onRefresh();
      } else {
        toast.error('Combat Failed', response.message || 'Unable to initiate combat');
      }
    } catch (err) {
      console.error('Combat error:', err);
      toast.error('Error', 'Failed to initiate combat');
    } finally {
      setInitiatingCombat(false);
      setSelectedTargetId(null);
    }
  };

  const getAlignmentIcon = (alignment: string) => {
    switch (alignment?.toLowerCase()) {
      case 'federation':
      case 'lawful':
        return '⭐';
      case 'neutral':
        return '➖';
      case 'pirate':
      case 'criminal':
        return '💀';
      default:
        return '❓';
    }
  };

  const safeZone = sectorFaction === 'federation';

  return (
    <>
    <BottomSheet
      visible={visible}
      onClose={onClose}
      title="Battle Station"
      emoji="⚔️"
      subtitle={safeZone ? '🛡️ Safe Zone' : '⚔️ PvP Zone'}
      footer={<Text style={styles.footerText}>💡 Attacking costs 1 turn. Combat is resolved immediately.</Text>}
    >
      {/* Depleted-defenses warning (#895) — shown before you pick a fight */}
      {myShipStats && (
        <DepletedDefensesBanner
          shields={myShipStats.shields}
          fighters={myShipStats.fighters}
          torps={myShipStats.torps}
          hull={myShipStats.hull}
          maxHull={myShipStats.maxHull}
          compact
        />
      )}

      {/* Corp Fleet (#442/#907) */}
      <Panel title="Corp Fleet" emoji="🛰️" accent="legend" value={fleet ? `${fleet.members.length}/3` : undefined}>
        {fleet ? (
          <>
            <Text style={styles.fleetInfoText}>
              {fleet.members.length} member{fleet.members.length === 1 ? '' : 's'}: {fleet.members.map((m: any) => m.displayName).join(', ')}
            </Text>
            {isFleetLeader && <Text style={styles.fleetHint}>You lead this fleet — your attacks below strike as a fleet.</Text>}
            <Row title="Leave the fleet" action={{ label: fleetBusy ? '…' : 'Leave Fleet', onPress: () => fleetAction(fleetLeave, 'Left the fleet.'), tone: 'ghost', disabled: fleetBusy }} />
          </>
        ) : (
          <>
            {canForm && (
              <Row title="Form a fleet" detail="Co-located corpmates can join and fight beside you." action={{ label: fleetBusy ? '…' : 'Form Fleet', onPress: () => fleetAction(fleetForm, 'Fleet formed.'), disabled: fleetBusy }} />
            )}
            {joinableFleets.map((jf) => (
              <Row
                key={jf.id}
                title={`${jf.memberCount}/3 · led by ${jf.members?.[0]?.displayName || 'corpmate'}`}
                action={{ label: 'Join', onPress: () => fleetAction(() => fleetJoin({ fleetId: jf.id }), 'Joined the fleet.'), tone: 'ghost', disabled: fleetBusy }}
              />
            ))}
            {!canForm && joinableFleets.length === 0 && (
              <EmptyState text="Join a corporation to fight as a fleet with co-located corpmates." />
            )}
            {fleetBusy && <ActivityIndicator size="small" color={COLORS.TEAL} />}
          </>
        )}
      </Panel>

      <Panel title="Targets" emoji="🎯" accent={playersInSector.length > 0 && !safeZone ? 'danger' : 'info'} value={`${playersInSector.length} detected`}>
        {playersInSector.length === 0 ? (
          <EmptyState text="No other players in this sector — move to populated sectors to find targets." />
        ) : (
          playersInSector.map((player) => {
            const busy = initiatingCombat && selectedTargetId === player.id;
            return (
              <Row
                key={player.id}
                emoji={getAlignmentIcon(player.alignment)}
                title={player.gamerName}
                detail={`Ship: ${player.shipClass || 'Unknown'} · ${player.alignment || 'Unknown'}`}
                action={{ label: `${busy ? '⏳' : '⚔️'} ${isFleetLeader ? 'Fleet Attack' : 'Attack'}`, onPress: () => handleInitiateCombat(player), tone: 'danger', disabled: initiatingCombat }}
              />
            );
          })
        )}
      </Panel>
    </BottomSheet>

    <CombatRecapModal
      visible={showRecap}
      data={recapData}
      onClose={() => {
        setShowRecap(false);
        setRecapData(null);
        if (recapData) {
          setTimeout(() => {
            handleMissionNotifications((recapData as any).missionNotifications, toast);
          }, 500);
        }
      }}
    />
    </>
  );
};

const styles = StyleSheet.create({
  fleetInfoText: { ...TEXT.BODY },
  fleetHint: { ...TEXT.ROW_DETAIL, color: ACCENT.legend, marginTop: 6 },
  footerText: { ...TEXT.DIM, textAlign: 'center', lineHeight: 18 },
});
