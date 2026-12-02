import React, { useState, useEffect } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import {
  planetGetInfo,
  planetAttack,
  planetCapture,
  planetClaim,
  starbaseGetInfo,
  planetRename,
} from '../../services/actions';
import { isPg } from '../../services/backend';
import { getShipScreenData } from '../../services/screenData';
import { usePlayerProfile } from '../contexts/PlayerProfileContext';
import { useToast } from '../contexts/ToastContext';
import { cargoVolumeOf, shipCargoCapacityOf, type CargoVolumes } from '../utils/planetCargo';
import { COLORS, SPACING } from '../theme';
import { ErrorState, LoadingState, Panel, SegmentedTabs } from '../components/ui';
import { LayoutPanels, type PanelRenderers } from '../contexts/UiLayoutContext';
import type { PlanetData } from '../components/planet/types';
import { PlanetOwnershipBanner } from '../components/planet/PlanetOwnershipBanner';
import { PlanetInfoPanel } from '../components/planet/PlanetInfoPanel';
import { PlanetStructuresSummaryPanel } from '../components/planet/PlanetStructuresSummaryPanel';
import { PlanetProductionPanel } from '../components/planet/PlanetProductionPanel';
import { PlanetShipCargoPanel, PlanetStoragePanel } from '../components/planet/PlanetStoragePanel';
import { PlanetTransferSheet } from '../components/planet/PlanetTransferSheet';
import { PlanetInfrastructurePanel } from '../components/planet/PlanetInfrastructurePanel';
import { PlanetDefensePanel } from '../components/planet/PlanetDefensePanel';
import { PlanetStarbasePanel } from '../components/planet/PlanetStarbasePanel';
import { PlanetShipsPanel } from '../components/planet/PlanetShipsPanel';
import { PlanetAdminPanel } from '../components/planet/PlanetAdminPanel';
import { tradingPostModel } from '../components/planet/tradingPostModel';
import { TradingPostBuildPanel } from '../components/planet/TradingPostBuildPanel';
import { TradingPostStockPanel } from '../components/planet/TradingPostStockPanel';
import { TradingPostTillPanel } from '../components/planet/TradingPostTillPanel';
import { TradingPostUpgradePanel } from '../components/planet/TradingPostUpgradePanel';
import { TradingPostInfoPanel, TradingPostRobPanel } from '../components/planet/TradingPostVisitorPanels';
import { PlanetAttackResultModal, PlanetRenameModal } from '../components/planet/PlanetModals';

/**
 * PlanetLandingScreen (3.0 E4, #510) — the thin composer for the Planet tab.
 * Chrome: header Panel (name · sector; value = owner) → ONE ownership
 * StatusBanner → SegmentedTabs (Overview · Storage · Structures · Trading
 * Post; the Production tab folded into Overview). Every Panel-sized unit
 * lives in components/planet/ with its registry key in its header comment,
 * so E7/E8 can reorder/hide by key. This file owns the planet + ship reads,
 * the claim / attack / capture / rename procedures, and the overlays.
 */
type PlanetTab = 'overview' | 'storage' | 'structures' | 'tradingPost';

interface PlanetLandingScreenProps {
  planetId: string;
  planetName?: string;
  /** Fires when the initial planet fetch settles — used by the landing cut-scene to mask latency */
  onInitialLoad?: () => void;
}

export const PlanetLandingScreen: React.FC<PlanetLandingScreenProps> = ({ planetId, planetName, onInitialLoad }) => {
  const { playerProfile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();

  const [loading, setLoading] = useState(true);
  const [planet, setPlanet] = useState<PlanetData | null>(null);
  const [shipCargo, setShipCargo] = useState({ fuel: 0, organics: 0, equipment: 0 });
  const [shipCargoCapacity, setShipCargoCapacity] = useState(65);
  /** Server hold volume in use (every lot, contraband included); null until loaded. */
  const [shipCargoUsed, setShipCargoUsed] = useState<number | null>(null);
  // Per-key hold volumes off screens.ship (contracts CargoVolumes) — the ONLY
  // volume table this screen knows; null until the ship payload lands.
  const [shipCargoVolumes, setShipCargoVolumes] = useState<CargoVolumes | null>(null);
  const [activeTab, setActiveTab] = useState<PlanetTab>('overview');
  const [transferVisible, setTransferVisible] = useState(false);
  /** pg starbase read model (item 23): vault for the owner, pool for corp members. */
  const [starbaseInfo, setStarbaseInfo] = useState<any | null>(null);
  const [attacking, setAttacking] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [attackResult, setAttackResult] = useState<any | null>(null);
  const [shipSectorId, setShipSectorId] = useState<string | null>(null);
  const [renameModalVisible, setRenameModalVisible] = useState(false);
  const [renameInput, setRenameInput] = useState('');
  const [renaming, setRenaming] = useState(false);

  // Owner-only (strict — corp managers may NOT rename), matches backend check
  const isPlanetOwner = !!planet?.ownerId && planet.ownerId === playerProfile?.playerId;

  useEffect(() => {
    loadPlanetData();
    loadShipData();
  }, [planetId]);

  const loadPlanetData = async () => {
    try {
      setLoading(true);
      console.log('Loading planet data for planetId:', planetId);
      const response = await planetGetInfo({ planetId });
      if (response.ok) {
        console.log('Planet data loaded:', JSON.stringify(response.data, null, 2));
        setPlanet({ ...response.data, id: response.data.planetId || response.data.id });
        // pg starbase section (item 23): vault balances + ship pool ride a
        // separate read model. Legacy seasons carry vault data on planetGetInfo.
        if (isPg() && response.data?.starbase?.built) {
          const sb = await starbaseGetInfo({ planetId });
          if (sb.ok) setStarbaseInfo(sb.data);
        } else if (isPg()) {
          setStarbaseInfo(null);
        }
      } else {
        toast.error('Error', response.message || 'Failed to load planet data');
      }
    } catch (error) {
      console.error('Error loading planet:', error);
      toast.error('Error', 'Failed to load planet data');
    } finally {
      setLoading(false);
      onInitialLoad?.();
    }
  };

  const loadShipData = async () => {
    try {
      const response = await getShipScreenData();
      if (response.ok && response.data) {
        // Extract cargo from composite endpoint
        const ship = response.data.ship;
        if (ship?.cargo) {
          const lots: any[] = Array.isArray(ship.cargo) ? ship.cargo : [];
          const aggregated = { fuel: 0, organics: 0, equipment: 0 };
          lots.forEach((lot: any) => {
            const commodity = lot.commodity as keyof typeof aggregated;
            if (commodity in aggregated) aggregated[commodity] += lot.units || 0;
          });
          setShipCargo(aggregated);
          // EFFECTIVE holds (compressors + hull signature) — never bare stats.holds.
          setShipCargoCapacity(shipCargoCapacityOf(ship) || 65);
          setShipCargoUsed(typeof response.data.cargoUsed === 'number' ? response.data.cargoUsed : null);
          setShipCargoVolumes(response.data.cargoVolumes ?? null);
        }
        setShipSectorId(ship?.currentSectorId || null);
      }
    } catch (error) {
      console.error('Error loading ship data:', error);
    }
  };

  const handleClaim = () => {
    confirm({
      title: 'Claim Planet',
      message: `Are you sure you want to claim ${planetName || 'this planet'}? This will cost ${(planet?.claimCost ?? 150000).toLocaleString()} credits and 1 turn.`,
      confirmText: 'Claim',
      onConfirm: async () => {
        try {
          setLoading(true);
          console.log('Attempting to claim planet:', planetId);
          const response = await planetClaim({ planetId });
          if (response.ok) {
            console.log('Planet claim successful:', response);
            toast.success('Success', 'Planet claimed successfully!');
            await new Promise((resolve) => setTimeout(resolve, 500));
            console.log('Refreshing planet data after claim...');
            await loadPlanetData();
            await refreshProfile();
          } else {
            console.log('Planet claim failed:', response);
            toast.error('Error', response.message || 'Failed to claim planet');
          }
        } catch (error) {
          console.error('Error claiming planet:', error);
          toast.error('Error', 'Failed to claim planet');
        } finally {
          setLoading(false);
        }
      },
    });
  };

  const handleAttack = () => {
    if (!planet) return;
    const shieldLevel = planet.structures?.shield ?? 0;
    const citadelLevel = planet.structures?.citadel ?? 0;
    const defenseParts = [shieldLevel > 0 ? `Level ${shieldLevel} shield` : '', citadelLevel > 0 ? `Level ${citadelLevel} citadel` : ''].filter(Boolean);
    const shieldInfo = defenseParts.length > 0 ? ` + ${defenseParts.join(' + ')}` : '';
    // Hull model (next-gen): no disabled state — a defeat strips shields and
    // spills into the hull; hull 0 = destroyed (escape pod). Legacy seasons
    // still run the old disable rule.
    const loseLine = isPg()
      ? 'If you LOSE: you lose ALL fighters, your shields are stripped, and the overflow tears into your hull — a ship at 0 hull is DESTROYED (escape pod).'
      : 'If you LOSE: your ship is DISABLED and you lose all fighters and shields.';
    confirm({
      title: 'Raid Planet',
      message: `Attack ${planet.name}?\n\nDefenses: ${planet.garrison.fighters} garrison fighters${shieldInfo}\n\nIf you WIN: plunder 25% of stored commodities, 10% of the owner's wallet (max 5,000), and destroy half the garrison.\n${loseLine}\n\nCost: 1 turn`,
      confirmText: 'Attack',
      onConfirm: async () => {
        try {
          setAttacking(true);
          const response = await planetAttack({ planetId });
          if (response.ok) {
            setAttackResult(response.data);
            await loadPlanetData();
            await loadShipData();
            await refreshProfile();
          } else {
            toast.error('Attack Failed', response.message || 'Could not attack planet');
          }
        } catch (error: any) {
          console.error('Error attacking planet:', error);
          toast.error('Error', error.message || 'Attack failed');
        } finally {
          setAttacking(false);
        }
      },
    });
  };

  const handleCapture = () => {
    if (!planet) return;
    confirm({
      title: 'Capture Planet',
      message: `Capture ${planet.name}?\n\nThe garrison is destroyed — the planet is yours for the taking. All structures, storage, and population transfer to you intact.\n\nA 24-hour truce will protect the planet from attack after capture.\n\nCost: 1 turn`,
      confirmText: 'Capture',
      onConfirm: async () => {
        try {
          setCapturing(true);
          const response = await planetCapture({ planetId });
          if (response.ok) {
            toast.success(
              'Planet Captured!',
              `${planet.name} is now yours${response.data?.previousOwnerName ? ` — seized from ${response.data.previousOwnerName}` : ''}. A ${response.data?.truceHours ?? 24}h truce protects it from attack.`,
            );
            await loadPlanetData();
            await loadShipData();
            await refreshProfile();
          } else {
            toast.error('Capture Failed', response.message || 'Could not capture planet');
          }
        } catch (error: any) {
          console.error('Error capturing planet:', error);
          toast.error('Error', error.message || 'Capture failed');
        } finally {
          setCapturing(false);
        }
      },
    });
  };

  const handleRenamePlanet = async () => {
    const newName = renameInput.trim();
    if (newName.length < 3 || newName.length > 30) {
      toast.error('Invalid Name', 'Planet name must be between 3 and 30 characters');
      return;
    }
    setRenaming(true);
    try {
      const response = await planetRename({ planetId, name: newName });
      if (response.ok) {
        const savedName = response.data?.name || newName;
        setPlanet((prev) => (prev ? { ...prev, name: savedName } : prev));
        setRenameModalVisible(false);
        toast.success('Planet Renamed', `This planet is now known as ${savedName}.`);
      } else {
        toast.error('Rename Failed', response.message || 'Failed to rename planet');
      }
    } catch (error) {
      console.error('Error renaming planet:', error);
      toast.error('Error', 'Failed to rename planet');
    } finally {
      setRenaming(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.container}>
        <LoadingState panels={3} />
      </View>
    );
  }
  if (!planet) {
    return (
      <View style={styles.container}>
        <ErrorState message="Failed to load planet data" onRetry={() => void loadPlanetData()} />
      </View>
    );
  }

  // Legacy sector ids look like `${galaxyId}-sector-42`; pg uses bare numbers.
  const headerSector = planet.sectorId?.includes('-sector-') ? planet.sectorId.split('-sector-')[1] : planet.sectorId;
  const ownerValue = !planet.ownerId ? 'Unclaimed' : isPlanetOwner ? 'Yours' : planet.ownerName ?? 'Owned';
  const cargoUsed = shipCargoUsed ?? cargoVolumeOf(shipCargo, shipCargoVolumes);
  const panelProps = { planetId, planet, reloadPlanet: loadPlanetData, reloadShip: loadShipData };
  const tp = tradingPostModel(planet, playerProfile, isPlanetOwner);
  // Managers get the build/stock/collect tab; everyone else gets it only when
  // there IS a post — that read-only view is where the robbery lives, and
  // hiding it is how the rob became unreachable.
  const showTradingPost = !!planet.canManage || !!planet.tradingPostId;
  const tabs: Array<{ id: PlanetTab; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'storage', label: 'Storage' },
    { id: 'structures', label: 'Structures' },
    ...(showTradingPost ? [{ id: 'tradingPost' as const, label: 'Trading Post' }] : []),
  ];
  const tab: PlanetTab = activeTab === 'tradingPost' && !showTradingPost ? 'overview' : activeTab;

  // Every Panel renders THROUGH the player's layout (3.0 E8, #514): one
  // `planet` registry list spans the four sub-tabs, so each renderer gates on
  // its sub-tab (plus its own condition) and the record owns order + hidden.
  // The header Panel and the ownership StatusBanner stay structural.
  const planetPanels: PanelRenderers = {
    // ── Overview ──
    'planet.info': () =>
      tab === 'overview' ? (
        <PlanetInfoPanel
          planet={planet}
          shipCargoVolumes={shipCargoVolumes}
          isPlanetOwner={isPlanetOwner}
          onRename={() => {
            setRenameInput(planet.name || '');
            setRenameModalVisible(true);
          }}
        />
      ) : null,
    'planet.structures-summary': () => (tab === 'overview' ? <PlanetStructuresSummaryPanel planet={planet} /> : null),
    'planet.production': () => (tab === 'overview' && planet.dailyOutput ? <PlanetProductionPanel planet={planet} /> : null),
    // ── Storage ──
    'planet.storage': () => (tab === 'storage' ? <PlanetStoragePanel planet={planet} shipCargoVolumes={shipCargoVolumes} onTransfer={() => setTransferVisible(true)} /> : null),
    'planet.ship-cargo': () => (tab === 'storage' ? <PlanetShipCargoPanel shipCargo={shipCargo} shipCargoUsed={cargoUsed} shipCargoCapacity={shipCargoCapacity} /> : null),
    // ── Structures ──
    'planet.infra': () => (tab === 'structures' ? <PlanetInfrastructurePanel {...panelProps} /> : null),
    'planet.defense': () => (tab === 'structures' ? <PlanetDefensePanel {...panelProps} planetName={planetName} isPlanetOwner={isPlanetOwner} /> : null),
    // Starbase — capstone base on a fully-maxed planet (#898). Owner-only
    // (server gates on ownerId === uid), so corp officers never see a dead wall (#1083).
    'planet.starbase': () => (tab === 'structures' && isPlanetOwner ? <PlanetStarbasePanel {...panelProps} starbaseInfo={starbaseInfo} /> : null),
    'planet.ships': () => (tab === 'structures' ? <PlanetShipsPanel {...panelProps} starbaseInfo={starbaseInfo} isPlanetOwner={isPlanetOwner} /> : null),
    'planet.admin': () => (tab === 'structures' ? <PlanetAdminPanel {...panelProps} isPlanetOwner={isPlanetOwner} /> : null),
    // ── Trading Post ── visitor view · build · manage
    'planet.tp-info': () => (tab === 'tradingPost' && !tp.canManage ? <TradingPostInfoPanel planet={planet} tp={tp} /> : null),
    'planet.tp-rob': () => (tab === 'tradingPost' && !tp.canManage ? <TradingPostRobPanel {...panelProps} /> : null),
    'planet.tp-build': () => (tab === 'tradingPost' && tp.canManage && !tp.hasPost ? <TradingPostBuildPanel {...panelProps} tp={tp} /> : null),
    'planet.tp-stock': () => (tab === 'tradingPost' && tp.canManage && tp.hasPost ? <TradingPostStockPanel {...panelProps} tp={tp} /> : null),
    // Till (pg): sales accrue here; the owner collects in person.
    'planet.tp-till': () =>
      tab === 'tradingPost' && tp.canManage && tp.hasPost && tp.pg && tp.tillCredits !== null ? <TradingPostTillPanel {...panelProps} tillCredits={tp.tillCredits} /> : null,
    'planet.tp-upgrade': () => (tab === 'tradingPost' && tp.canManage && tp.hasPost ? <TradingPostUpgradePanel {...panelProps} tp={tp} /> : null),
  };

  return (
    <View style={styles.container}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.body} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        {/* Prominent planet name header — players couldn't identify the planet
            without digging into the Overview tab or the Galactic Feed (#875).
            Registry key `planet.header` (pinned). */}
        <Panel title={planet.name || 'Unnamed Planet'} emoji="🪐" subtitle={headerSector ? `Sector ${headerSector}` : undefined} value={ownerValue} accent={isPlanetOwner ? 'economy' : 'info'} />

        <PlanetOwnershipBanner planet={planet} shipSectorId={shipSectorId} attacking={attacking} capturing={capturing} onClaim={handleClaim} onAttack={handleAttack} onCapture={handleCapture} />

        <SegmentedTabs tabs={tabs} active={tab} onChange={setActiveTab} />

        <LayoutPanels tab="planet" renderers={planetPanels} />
      </ScrollView>

      <PlanetTransferSheet
        visible={transferVisible}
        onClose={() => setTransferVisible(false)}
        planetId={planetId}
        planet={planet}
        shipCargo={shipCargo}
        shipCargoUsed={cargoUsed}
        shipCargoCapacity={shipCargoCapacity}
        shipCargoVolumes={shipCargoVolumes}
        onDone={async () => {
          await loadPlanetData();
          await loadShipData();
        }}
      />

      <PlanetRenameModal
        visible={renameModalVisible}
        value={renameInput}
        onChange={setRenameInput}
        busy={renaming}
        onCancel={() => {
          setRenameModalVisible(false);
          setRenameInput('');
        }}
        onSave={() => void handleRenamePlanet()}
      />

      <PlanetAttackResultModal result={attackResult} onClose={() => setAttackResult(null)} />
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.BACKGROUND },
  scroll: { flex: 1 },
  body: { padding: SPACING.LG, paddingBottom: SPACING.XXL },
});
