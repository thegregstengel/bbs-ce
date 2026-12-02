import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, StyleSheet, ImageBackground } from 'react-native';
import { MissionsTab } from '../components/missions/MissionsTab';
import { DepletedDefensesBanner } from '../components/combat/DepletedDefensesBanner';
import { ShipPanel } from '../components/ship/ShipPanel';
import { CombatPanel } from '../components/ship/CombatPanel';
import { HoldPanel } from '../components/ship/HoldPanel';
import { StandingPanel } from '../components/ship/StandingPanel';
import { HoldingsPanel } from '../components/ship/HoldingsPanel';
import { LogPanel } from '../components/ship/LogPanel';
import { BeaconsPanel } from '../components/ship/bridge/BeaconsPanel';
import { OrdnancePanel } from '../components/ship/bridge/OrdnancePanel';
import { LimpetsPanel } from '../components/ship/bridge/LimpetsPanel';
import { CloakPanel } from '../components/ship/bridge/CloakPanel';
import { ErrorState, LoadingState, Panel, Row, SegmentedTabs } from '../components/ui';
import { useNetwork } from '../contexts/NetworkContext';
import { useNavigation } from '../contexts/NavigationContext';
import { LayoutPanels, type PanelRenderers } from '../contexts/UiLayoutContext';
import { bountyList, type PgClaimGroup } from '../../services/actions';
import { getShipScreenData } from '../../services/screenData';
import { isPg } from '../../services/backend';
import { useGalaxy } from '../contexts/GalaxyContext';
import { type WantedStatusRow } from '../../services/wantedStatus';
import { COLORS, SPACING } from '../theme';

/**
 * ShipScreen (3.0 E3, #509) — a thin composer. Tabs: Missions · Stats ·
 * Bridge (Contracts was RETIRED into Stats › Standing; Corps moved to
 * Comms › Corp in E6a, #512). The screen owns the one `screens.ship` load + the pg
 * bounty ledger, and hands slices to the Panel components under
 * components/ship/ (E7/E8 reorder and hide them by their registry keys).
 *
 * Bridge › Scanners, its Scan Results strip and the ScanDeployablesModal are
 * RETIRED (E11 leg 4, THE SWITCH): scans run from the STARNAV chart's
 * SectorDetail ("Scan around me" — rings on the chart, results persisted),
 * and clearing hostile ordnance moved there too (own-sector action).
 */
interface ShipScreenProps {
  isVisible?: boolean;
}

type ShipTab = 'missions' | 'stats' | 'actions';

const TABS: ReadonlyArray<{ id: ShipTab; label: string }> = [
  // Missions moved here from the Feed tab (comms-hub v0.3 §1.4):
  // it is the captain's to-do list, not comms.
  { id: 'missions', label: 'Missions' },
  { id: 'stats', label: 'Stats' },
  { id: 'actions', label: 'Bridge' },
];

export const ShipScreen: React.FC<ShipScreenProps> = ({ isVisible = true }) => {
  const { currentGalaxy, shipRefreshKey } = useGalaxy();
  const { isConnected } = useNetwork();
  const { navigateToTab } = useNavigation();

  const [activeTab, setActiveTab] = useState<ShipTab>('stats');
  const [loading, setLoading] = useState(true);
  const [playerProfile, setPlayerProfile] = useState<any>(null);
  const [shipInfo, setShipInfo] = useState<any>(null);
  const [factionData, setFactionData] = useState<any>(null);
  const [missions, setMissions] = useState<any[]>([]);
  const [bounties, setBounties] = useState<any[]>([]);
  const [wantedStatus, setWantedStatus] = useState<WantedStatusRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notInGalaxy, setNotInGalaxy] = useState<boolean>(false);

  // Recent sectors — the read-only Flight Log (gap #28; warp UI is NavScreen's, #831).
  const [recentSectors, setRecentSectors] = useState<Array<{
    sectorId: string;
    galaxyId: string;
    lastVisited: any;
    visitCount: number;
    sectorType: string;
    territory?: string;
  }>>([]);

  // pg bounty ledger: posted bounties, exposure, registry claims — one
  // bounty.board query through the seam (#120 / item 18). Rendered in the
  // Stats › Standing panel since the Contracts tab retired (3.0 E3).
  const [ledger, setLedger] = useState<{
    bounties: any[];
    totalOnMe: number;
    claims: PgClaimGroup[];
  } | null>(null);
  const [ledgerError, setLedgerError] = useState<string | null>(null);

  // Event special items / cosmetics / boosters (#1117) — surfaced by shipGetScreenData.
  const [eventItems, setEventItems] = useState<any[]>([]);
  const [cosmetics, setCosmetics] = useState<any[]>([]);
  const [boosters, setBoosters] = useState<{ xp: any; credit: any } | null>(null);
  // Permanent event-item equip slots (#1111).
  const [equipSlots, setEquipSlots] = useState<{ used: number; max: number }>({ used: 0, max: 0 });

  const loadLedger = async () => {
    if (!isPg()) return;
    try {
      const response = await bountyList({});
      if (response.ok && response.data) {
        setLedger({
          bounties: response.data.bounties || [],
          totalOnMe: response.data.totalOnMe || 0,
          claims: response.data.claims || [],
        });
        setLedgerError(null);
      } else {
        // Surface the failure (v2.0.7) — a silent miss rendered "A clean
        // ledger" over a load error, hiding real exposure/claims.
        setLedgerError(response.message || 'Failed to load your ledger');
      }
    } catch (err) {
      console.error('Error loading bounty ledger:', err);
      setLedgerError('Failed to load your ledger');
    }
  };

  const loadScreenData = async () => {
    try {
      setLoading(true);
      setError(null);
      setNotInGalaxy(false);

      const response = await getShipScreenData({ sectorLimit: 8 });

      if (!response.ok) {
        setError(response.message || 'Failed to load ship data');
        return;
      }

      const { player, factionInfo, notInGalaxy: noGalaxy, ship, cargo, cargoUsed, cargoCapacity, missions: missionsData, bounties: bountiesData, recentSectors: sectors, eventItems: items, cosmetics: owned, boosters: activeBoosters, equipSlots: slots } = response.data;

      if (player) setPlayerProfile(player);

      // Event special items / cosmetics / boosters (#1117)
      setEventItems(items || []);
      setCosmetics(owned || []);
      setBoosters(activeBoosters || null);
      setEquipSlots(slots || { used: 0, max: 0 }); // #1111 equip slots

      if (noGalaxy) {
        setNotInGalaxy(true);
        return;
      }

      if (ship) {
        setShipInfo({ ship, cargo, cargoUsed, cargoCapacity });
      }

      if (factionInfo) setFactionData(factionInfo);

      // Legacy seasons show only accepted (active) missions — all types.
      // Available missions are discovered and accepted at the Starport.
      // (pg ignores this: Standing renders the bounty ledger instead.)
      if (missionsData) {
        setMissions(missionsData.active || []);
      }

      setBounties(bountiesData || []);
      setWantedStatus(response.data.wantedStatus ?? null);

      setRecentSectors(sectors || []);

    } catch (err) {
      console.error('Error loading ship screen data:', err);
      setError('Failed to load ship data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadScreenData();
    loadLedger();
  }, []);

  // Re-fetch data when screen becomes visible (handles keep-alive tab stale data)
  useEffect(() => {
    if (isVisible) {
      loadScreenData();
      loadLedger();
    }
  }, [isVisible]);

  // Reload when ship is purchased from StarportScreen
  useEffect(() => {
    if (shipRefreshKey > 0) {
      loadScreenData();
    }
  }, [shipRefreshKey]);

  // Clear cached data when galaxy changes
  useEffect(() => {
    console.log('ShipScreen: Galaxy changed, clearing cached data');
    setPlayerProfile(null);
    setShipInfo(null);
    setFactionData(null);
    setMissions([]);
    setLedger(null);
    setRecentSectors([]); // Clear recent sectors from old galaxy
    setError(null);
    setNotInGalaxy(false);
    // Reload data for new galaxy
    if (isVisible) {
      loadScreenData();
      loadLedger();
    }
  }, [currentGalaxy?.galaxyId]);


  const inventory = (playerProfile as any)?.inventory ?? {};
  const sectorId: string | undefined = shipInfo?.ship?.currentSectorId;

  // Stats: six Panels (ship · combat · hold · standing · holdings · log) with
  // the hull/defenses alarm pinned above them. The Panels render THROUGH the
  // player's `ship` layout (3.0 E8, #514); the banner is structural.
  const renderStats = () => {
    if (!shipInfo) return null;
    const ship = shipInfo.ship;
    const statsPanels: PanelRenderers = {
      'ship.ship': () => <ShipPanel ship={ship} eventItems={eventItems} cosmetics={cosmetics} boosters={boosters} equipSlots={equipSlots} onChanged={loadScreenData} />,
      'ship.combat': () => <CombatPanel ship={ship} />,
      'ship.hold': () => <HoldPanel ship={ship} cargo={shipInfo.cargo} cargoUsed={shipInfo.cargoUsed} cargoCapacity={shipInfo.cargoCapacity} inventory={inventory} onChanged={loadScreenData} />,
      'ship.standing': () => (
        <StandingPanel
          wantedStatus={wantedStatus}
          bounties={bounties}
          missions={missions}
          playerProfile={playerProfile}
          factionData={factionData}
          ledger={ledger}
          ledgerError={ledgerError}
          onRetryLedger={() => void loadLedger()}
        />
      ),
      'ship.holdings': () => <HoldingsPanel />,
      'ship.log': () => <LogPanel recentSectors={recentSectors} />,
    };
    return (
      <View style={styles.tabContent}>
        <DepletedDefensesBanner
          shields={ship.stats.shields || 0}
          fighters={ship.stats.fighters || 0}
          torps={ship.stats.torps || 0}
          hull={ship.stats.hull}
          maxHull={ship.baseStats?.hull}
        />
        <LayoutPanels tab="ship" renderers={statsPanels} />
      </View>
    );
  };

  // Bridge: beacons · ordnance · limpets · cloak, THROUGH the player's
  // `bridge` layout (3.0 E8). Scanners retired into the STARNAV chart (E11).
  // Jettison Workers moved to Stats › Hold; warp controls are NavScreen's (#831).
  const bridgePanels: PanelRenderers = {
    'bridge.beacons': () => <BeaconsPanel sectorId={sectorId} beaconsAboard={inventory.beacons || 0} isConnected={isConnected} onChanged={loadScreenData} />,
    'bridge.ordnance': () => <OrdnancePanel sectorId={sectorId} refreshKey={`${isVisible ? 1 : 0}:${shipRefreshKey}`} onChanged={loadScreenData} />,
    'bridge.limpets': () => <LimpetsPanel sectorId={sectorId} limpetsAboard={inventory.limpets || 0} onChanged={loadScreenData} />,
    'bridge.cloak': () => <CloakPanel cloakedUntil={(playerProfile as any)?.cloakedUntil} legacyDeviceCount={inventory.shipCloakingDevices || 0} isConnected={isConnected} onChanged={loadScreenData} />,
  };
  const renderBridge = () => (
    <View style={styles.tabContent}>
      <LayoutPanels tab="bridge" renderers={bridgePanels} />
    </View>
  );

  return (
    <ImageBackground
      source={require('../../assets/backgrounds/ship.webp')}
      style={styles.backgroundImage}
      imageStyle={styles.backgroundImageStyle}
    >
      <View style={styles.container}>
        {loading ? (
          <ScrollView style={styles.content} showsVerticalScrollIndicator={false}>
            <LoadingState panels={3} />
          </ScrollView>
        ) : notInGalaxy ? (
          <ScrollView style={styles.content} showsVerticalScrollIndicator={false}>
            <Panel title="Not in a galaxy yet" emoji="🌌" accent="attention">
              <Text style={styles.notInGalaxyText}>
                Head to Settings to browse available seasons and join one to see your ship stats and upgrades.
              </Text>
              <Row emoji="🌌" title="Browse & Join a Galaxy" onPress={() => navigateToTab('settings')} />
            </Panel>
          </ScrollView>
        ) : error ? (
          <View style={styles.content}>
            <ErrorState message={error} onRetry={loadScreenData} retryLabel="Reload" />
          </View>
        ) : (
          <>
            <SegmentedTabs tabs={TABS} active={activeTab} onChange={setActiveTab} style={styles.tabs} />

            {/* MissionsTab owns its own load AND its ScrollView +
                pull-to-refresh, so it renders beside the content scroller,
                never inside it. */}
            {activeTab === 'missions' ? (
              <MissionsTab />
            ) : (
              <ScrollView style={styles.content} showsVerticalScrollIndicator={false}>
                {activeTab === 'stats' && renderStats()}
                {activeTab === 'actions' && renderBridge()}
              </ScrollView>
            )}
          </>
        )}
      </View>
    </ImageBackground>
  );
};

const styles = StyleSheet.create({
  backgroundImage: { flex: 1 },
  backgroundImageStyle: { opacity: 0.75 },
  container: { flex: 1, backgroundColor: 'rgba(10, 25, 47, 0.7)' },
  tabs: { paddingHorizontal: SPACING.SM, marginBottom: 0 },
  content: { flex: 1 },
  tabContent: { padding: SPACING.LG, paddingBottom: SPACING.XXL },
  notInGalaxyText: { color: COLORS.TEXT_SECONDARY, fontSize: 13, lineHeight: 18, marginBottom: SPACING.SM },

});
