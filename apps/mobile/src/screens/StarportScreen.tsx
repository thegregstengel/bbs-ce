import React, { useState, useEffect } from 'react';
import { BackHandler, ScrollView, StyleSheet, View } from 'react-native';
import { getMissions, portGetShipCatalog, starportGetSupplyCatalog } from '../../services/actions';
import { isPg } from '../../services/backend';
import { getStarportScreenData } from '../../services/screenData';
import { COMBAT_STAT_CONFIG, type CombatStat } from '../constants/resourceTypes';
import { usePlayerProfile } from '../contexts/PlayerProfileContext';
import { useToast } from '../contexts/ToastContext';
import type { ReputationPricingInfo } from '../contexts/PortContext';
import { useGalaxy } from '../contexts/GalaxyContext';
import { useCutscene } from '../contexts/CutsceneContext';
import { buildStarportDirectory, type DirectoryEntry, type StarportPlaceId } from '../../services/portDirectory';
import { COLORS, SPACING } from '../theme';
import { ErrorState, LoadingState, Panel, StatusBanner, SubScreen } from '../components/ui';
import { BountyBoardSubScreen } from '../components/port/BountyBoardSubScreen';
import { HangarPanel } from '../components/ship/HangarPanel';
import { RepairCompleteModal } from '../components/RepairCompleteModal';
import { ArrestModal, type ArrestInfo } from '../components/port/ArrestModal';
import { PLACE_LABEL_OVERRIDES, StarportDirectoryPanel } from '../components/starport/StarportDirectoryPanel';
import { ShipyardPage } from '../components/starport/ShipyardPage';
import { ShipSalesPage } from '../components/starport/ShipSalesPage';
import { ShipCatalogPage } from '../components/starport/ShipCatalogPage';
import { MissionsPage } from '../components/starport/MissionsPage';
import { RecruitmentPanel } from '../components/starport/RecruitmentPanel';
import { SupplyPanel } from '../components/starport/SupplyPanel';
import type { ShipCatalogEntry, ShipyardCtx, SupplyItem } from '../components/starport/types';

/**
 * StarportScreen (3.0 E4, #510) — the thin composer for the Starport tab.
 * The directory is ONE Services Panel of rows; each place renders on the
 * SubScreen shell (← Back) INSIDE the tab area — `activePlace` swaps the
 * body (the RAW full-screen place modal is retired). Panel-sized units live
 * in components/starport/ with their registry keys; this file owns the
 * starport / ship / missions / catalog / supply reads, the arrest routing,
 * and the two modals that stay (RepairComplete, Arrest).
 */
interface StarportScreenProps {
  starportId: string;
  onBack: () => void;
  /** Fires when the initial starport fetch settles — used by the docking cut-scene to mask latency */
  onInitialLoad?: () => void;
  /**
   * ONE DOCK, ONE DOOR: the merged Station Directory also lists the catalog
   * service cards (trading floor, bank, tavern, defense…). Those open the Nav
   * port sub-screens, so the tap is handed back to NavScreen, which owns
   * PortContext's `currentMode`. Absent = the service rows are not rendered.
   */
  onServiceSelect?: (service: string) => void;
}

type PlaceType = StarportPlaceId;

export const StarportScreen: React.FC<StarportScreenProps> = ({ starportId, onInitialLoad, onServiceSelect }) => {
  const { refreshProfile } = usePlayerProfile();
  const { toast } = useToast();
  const { bumpShipRefresh } = useGalaxy();
  const { playCutscene } = useCutscene();
  const [loading, setLoading] = useState(true);
  const [starportInfo, setStarportInfo] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  // Arrest-at-dock (factions §14): raised when any dock action returns ARRESTED_AT_DOCK.
  const [arrest, setArrest] = useState<ArrestInfo | null>(null);
  const [activePlace, setActivePlace] = useState<PlaceType | null>(null);

  /**
   * THE merged Station Directory for this dock (ONE DOCK, ONE DOOR). Every
   * row is gated on the `services` array the wire carries for this port row
   * (plus `isRegistryArchetype` for the bounty registry) — so no
   * archetype→services table can drift here. `onServiceSelect` is absent
   * only if the screen is mounted outside NavScreen; without it the service
   * rows have nowhere to go, so they are dropped rather than rendered dead.
   */
  const directory: DirectoryEntry[] = React.useMemo(() => {
    const rows = buildStarportDirectory({
      archetype: starportInfo?.archetype ?? null,
      services: (starportInfo?.services ?? []) as string[],
      faction: starportInfo?.faction,
    });
    // #581 registry-only dock: the capital refuses you but holds a warrant —
    // its registry is the one door open. Nothing else is listed (the server
    // refuses every other service here anyway).
    if (starportInfo?.registryOnly) return rows.filter((r) => r.kind === 'place' && r.place === 'bountyBoard');
    return onServiceSelect ? rows : rows.filter((r) => r.kind === 'place');
  }, [starportInfo?.archetype, starportInfo?.services, starportInfo?.faction, starportInfo?.registryOnly, onServiceSelect]);

  // Shipyard state — `shipyardProcessing` is the ONE busy flag shared by every shipyard Panel.
  const [shipInfo, setShipInfo] = useState<any>(null);
  const [loadingShipInfo, setLoadingShipInfo] = useState(false);
  const [shipyardProcessing, setShipyardProcessing] = useState(false);
  const [repairResult, setRepairResult] = useState<any>(null);

  // Ship sales state
  const [availableShips, setAvailableShips] = useState<any[]>([]);
  // Full ship catalog (#998) — all classes with specs, from the backend
  // SHIP_CLASSES source of truth. Doubles as the lookup map that replaced the
  // old hardcoded SHIP_CLASS_DATA constant.
  const [shipCatalog, setShipCatalog] = useState<ShipCatalogEntry[]>([]);
  const [catalogMap, setCatalogMap] = useState<Record<string, ShipCatalogEntry>>({});
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [showCatalog, setShowCatalog] = useState(false);

  // Missions state
  const [missionsData, setMissionsData] = useState<any>(null);
  const [loadingMissions, setLoadingMissions] = useState(false);

  // Supply: pg live items-catalog rows (THE price authority) + the v2.0.7 error surface.
  const [supplyPrices, setSupplyPrices] = useState<SupplyItem[] | null>(null);
  const [supplyPricesError, setSupplyPricesError] = useState<string | null>(null);

  // Reputation pricing state
  const [reputationPricing, setReputationPricing] = useState<ReputationPricingInfo | null>(null);
  // Exact faction×trader price multiplier from getScreenData (#1039) — apply to
  // surfaces still priced from client constants so display == the real charge.
  const [reputationMultiplier, setReputationMultiplier] = useState<number>(1);
  const adjustPrice = (base: number) => Math.max(1, Math.round(base * (reputationMultiplier || 1)));
  // Restock unit prices from the wire (v2.0.7, "never a local copy"): pg
  // quotes ride the shipyard catalog (service discount included); the 75/150
  // client constants remain only as the legacy fallback.
  const restockUnitPrice = (stat: CombatStat): number => {
    const wire = shipInfo?.restockPrices;
    if (wire) return stat === 'torps' ? wire.perTorp : wire.perFighter;
    return adjustPrice(COMBAT_STAT_CONFIG[stat].unitPrice);
  };

  useEffect(() => {
    loadStarportData();
  }, [starportId]);

  // pg: fetch the Supply shop's real prices when the shop opens.
  // v2.0.7: failures surface (error + retry) instead of an eternal spinner.
  const loadSupplyPrices = async () => {
    setSupplyPricesError(null);
    try {
      const res = await starportGetSupplyCatalog();
      if (res.ok && res.data?.items) setSupplyPrices(res.data.items as SupplyItem[]);
      else setSupplyPricesError(res.message || 'Unable to load supply prices.');
    } catch (err) {
      console.error('Supply price load error:', err);
      setSupplyPricesError('Unable to load supply prices.');
    }
  };
  useEffect(() => {
    if (activePlace !== 'supply' || !isPg() || supplyPrices) return;
    loadSupplyPrices();
  }, [activePlace]);

  // Android back closes the open page (what the retired place Modal's onRequestClose did).
  useEffect(() => {
    if (!activePlace) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (showCatalog) setShowCatalog(false);
      else closeModal();
      return true;
    });
    return () => sub.remove();
  }, [activePlace, showCatalog]);

  /**
   * Route action failures: dockside arrests get the dramatic modal (factions
   * §14 — the seizure already happened server-side; this dock was blocked and
   * the next attempt proceeds), everything else keeps its toast.
   */
  const surfaceFailure = (title: string, response: any, fallback: string) => {
    if (response?.code === 'ARRESTED_AT_DOCK') {
      setArrest({ faction: response?.details?.faction ?? 'federation', amount: response?.details?.amount, message: response?.message });
      return;
    }
    if (response?.code === 'DOCKING_DENIED_BOUNTY') {
      toast.error('Docking Denied — Outstanding Warrant', response?.message || 'Settle your bounty before docking.');
      return;
    }
    if (response?.code === 'DOCKING_DENIED') {
      // Surrender at the registry (#410): the payoff is the one service a
      // refusing capital still allows.
      toast.error('Docking Denied', `${response?.message || 'This starport refuses you docking clearance.'} You can still settle a warrant at this port's bounty registry.`);
      return;
    }
    toast.error(title, response?.message || fallback);
  };

  const loadStarportData = async () => {
    try {
      setLoading(true);
      setError(null);
      const response = await getStarportScreenData({ starportId });
      if (!response.ok) {
        setError(response.message || 'Failed to load starport information');
        return;
      }
      const { starportInfo: info, ship: preloadedShip, reputationPricing: repPricing, reputationMultiplier: repMult } = response.data;
      setReputationMultiplier(typeof repMult === 'number' && repMult > 0 ? repMult : 1);
      // Set starport info (same shape as starportGetInfo response)
      if (info) setStarportInfo(info);
      // Pre-seed ship info — Shipyard and Ship Sales open instantly, no spinner
      if (preloadedShip) setShipInfo(preloadedShip);
      // Store reputation pricing info
      if (repPricing) setReputationPricing(repPricing);
    } catch (err) {
      console.error('Error loading starport data:', err);
      setError('Unable to connect to starport');
    } finally {
      setLoading(false);
      onInitialLoad?.();
    }
  };

  const handleVisit = (placeId: PlaceType) => {
    setActivePlace(placeId);
    // Always reload ship info on Shipyard/Ship Sales open — ensures fresh data
    if (placeId === 'shipyard') loadShipInfo();
    if (placeId === 'shipSales') loadShipSalesData();
    if (placeId === 'contracts') loadMissions();
  };

  const loadMissions = async () => {
    setLoadingMissions(true);
    try {
      const response = await getMissions();
      if (response.ok && response.data) setMissionsData(response.data);
    } catch (err) {
      console.error('Error loading missions:', err);
    } finally {
      setLoadingMissions(false);
    }
  };

  // Fetch the full ship catalog (#998) once and cache it as both an array (for
  // the catalog page) and a classKey→entry map (the fallback lookup that
  // replaced the hardcoded SHIP_CLASS_DATA). Returns the map so callers can use
  // it synchronously without waiting on a state update.
  const loadShipCatalog = async (): Promise<Record<string, ShipCatalogEntry>> => {
    if (Object.keys(catalogMap).length > 0) return catalogMap;
    setCatalogLoading(true);
    try {
      const res = await portGetShipCatalog();
      // v2.0.7: surface failures — a silent {} left the catalog empty with no explanation.
      if (res?.ok === false) toast.error('Ship Catalog Unavailable', res.message || 'Unable to load the ship catalog.');
      const ships: ShipCatalogEntry[] = res?.ships || [];
      const map: Record<string, ShipCatalogEntry> = {};
      ships.forEach((s) => { map[s.classKey] = s; });
      setShipCatalog(ships);
      setCatalogMap(map);
      return map;
    } catch (err) {
      console.error('Error loading ship catalog:', err);
      toast.error('Ship Catalog Unavailable', 'Unable to load the ship catalog.');
      return {};
    } finally {
      setCatalogLoading(false);
    }
  };

  const loadShipSalesData = async () => {
    try {
      // Single fresh fetch — use response data directly to avoid stale closure on starportInfo
      const [response, catMap] = await Promise.all([getStarportScreenData({ starportId }), loadShipCatalog()]);
      if (!response.ok) {
        // v2.0.7: surface it — a silent return left "No Ships Available" lying.
        toast.error('Ship Sales Unavailable', response.message || 'Unable to load ship inventory.');
        return;
      }
      const { starportInfo: info, ship: preloadedShip } = response.data;
      if (info) setStarportInfo(info);
      if (preloadedShip) setShipInfo(preloadedShip);
      if (info?.shipStock) {
        const ships = Object.entries(info.shipStock).map(([classKey, stock]: [string, any]) => {
          const localClass = catMap[classKey];
          return {
            classKey,
            quantity: stock.quantity,
            price: stock.price,
            baseStats: stock.baseStats || localClass?.baseStats || { holds: 0, shields: 0, fighters: 0, torps: 0 },
            upgradeCaps: stock.upgradeCaps || localClass?.upgradeCaps || { holds: 1.0, shields: 0.5, fighters: 1.0, torps: 1.0 },
            escape: stock.escape ?? localClass?.escape ?? 0.3,
            tier: stock.tier ?? localClass?.tier ?? 1,
            role: stock.role ?? localClass?.role ?? '',
            special: stock.special ?? localClass?.special ?? '',
            name: stock.name ?? localClass?.name ?? classKey,
            xpRequired: stock.xpRequired ?? localClass?.xpRequired ?? 0,
            // Server-evaluated gate (factions §6): denial covers the T3+
            // faction-hull allegiance lock, not just XP.
            canPurchase: stock.canPurchase !== false,
            denial: stock.denial ?? null,
            unlock: stock.unlock ?? null,
            faction: stock.faction ?? null,
            swap: stock.swap ?? null,
            // #353: "+N holds ≈ +X cr/turn on your route" (server-estimated).
            routeValue: stock.routeValue ?? null,
          };
        });
        setAvailableShips(ships);
      }
    } catch (err) {
      console.error('Error loading ship sales data:', err);
      toast.error('Ship Sales Unavailable', 'Unable to load ship inventory. Please try again.');
    }
  };

  const loadShipInfo = async () => {
    setLoadingShipInfo(true);
    try {
      const response = await getStarportScreenData({ starportId });
      if (response.ok && response.data?.ship) {
        setShipInfo(response.data.ship);
      } else if (!response.ok) {
        // v2.0.7: surface it — the shipyard showed a bare "unable to load" with no reason and no toast.
        toast.error('Ship Info Unavailable', response.message || 'Unable to load ship information.');
      }
    } catch (err) {
      console.error('Error loading ship info:', err);
      toast.error('Ship Info Unavailable', 'Unable to load ship information. Please try again.');
    } finally {
      setLoadingShipInfo(false);
    }
  };

  const closeModal = () => {
    setActivePlace(null);
    setShowCatalog(false);
    // Reset page state (but NOT shipInfo — preserve it between opens;
    // new ship data loaded by loadShipInfo() after purchase stays valid)
    setAvailableShips([]);
    setMissionsData(null);
  };

  // Loading state
  if (loading) {
    return (
      <View style={styles.container}>
        <View style={styles.body}>
          <LoadingState panels={3} />
        </View>
      </View>
    );
  }

  // Error state
  if (error || !starportInfo) {
    return (
      <View style={styles.container}>
        <View style={styles.body}>
          <Panel title="Starport Unavailable" emoji="🏭" accent="danger">
            <ErrorState message={error || 'Unable to load starport information'} onRetry={() => void loadStarportData()} />
          </Panel>
        </View>
      </View>
    );
  }

  const shipyardCtx: ShipyardCtx = {
    starportId,
    shipInfo,
    loadingShipInfo,
    reloadShipInfo: loadShipInfo,
    busy: shipyardProcessing,
    setBusy: setShipyardProcessing,
    surfaceFailure,
    reputationPricing,
    restockUnitPrice,
    onRepaired: setRepairResult,
  };

  const place = activePlace ? directory.find((p) => p.kind === 'place' && p.place === activePlace) : undefined;

  const renderPlaceBody = () => {
    switch (activePlace) {
      case 'shipyard':
        return <ShipyardPage ctx={shipyardCtx} />;
      case 'shipSales':
        return (
          <ShipSalesPage
            starportId={starportId}
            shipInfo={shipInfo}
            loading={loadingShipInfo}
            availableShips={availableShips}
            catalogCount={shipCatalog.length}
            reputationPricing={reputationPricing}
            surfaceFailure={surfaceFailure}
            onOpenCatalog={() => { setShowCatalog(true); loadShipCatalog(); }}
            onPurchased={async () => {
              setShipInfo(null);
              await refreshProfile();
              await loadStarportData();
              await loadShipInfo();
              bumpShipRefresh();
            }}
            onClose={closeModal}
            playCutscene={playCutscene}
          />
        );
      case 'hangar':
        return (
          <Panel title="Your Ships" emoji="🛸" subtitle="Switch your active ship or sell a hull. Your active ship stays with you; the rest wait here.">
            <HangarPanel onChange={() => { loadShipInfo(); bumpShipRefresh(); }} />
          </Panel>
        );
      case 'contracts':
        return <MissionsPage missionsData={missionsData} loading={loadingMissions} reload={loadMissions} playCutscene={playCutscene} />;
      case 'bountyBoard':
        return <BountyBoardSubScreen onBack={closeModal} starportId={starportId} starportFaction={starportInfo?.faction || 'federation'} />;
      case 'recruitment':
        return <RecruitmentPanel reputationPricing={reputationPricing} surfaceFailure={surfaceFailure} />;
      case 'supply':
        return <SupplyPanel supplyPrices={supplyPrices} supplyPricesError={supplyPricesError} reload={() => void loadSupplyPrices()} reputationPricing={reputationPricing} surfaceFailure={surfaceFailure} />;
      default:
        return null;
    }
  };

  return (
    <View style={styles.container}>
      {place && activePlace ? (
        showCatalog ? (
          <ShipCatalogPage shipCatalog={shipCatalog} loading={catalogLoading} stockedHere={new Set(availableShips.map((s) => s.classKey))} onBack={() => setShowCatalog(false)} />
        ) : (
          <SubScreen
            title={PLACE_LABEL_OVERRIDES[activePlace] ?? place.name}
            emoji={place.icon}
            subtitle={PLACE_LABEL_OVERRIDES[activePlace] ? place.name : starportInfo.name}
            onBack={closeModal}
            backLabel="Dock"
            // The bounty board owns its own ScrollView (pull-to-refresh), so the shell doesn't scroll.
            scroll={activePlace !== 'bountyBoard'}
            bodyStyle={activePlace === 'bountyBoard' ? styles.flush : undefined}
          >
            {renderPlaceBody()}
          </SubScreen>
        )
      ) : (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
          {/* #581 registry-only dock: say WHY the rest is shut and where the way out is. */}
          {starportInfo.registryOnly && (
            <StatusBanner
              accent="danger"
              emoji="🚨"
              title="Docking refused — registry only"
              detail={`${starportInfo.registryOnly.reason}. The ${starportInfo.registryOnly.faction === 'pirate' ? 'Syndicate' : 'Federation'} registry still takes payment on your warrant — settle it to clear the bounty.`}
              action={{ label: 'Settle warrant', onPress: () => handleVisit('bountyBoard') }}
            />
          )}
          {/* Reputation band banner (registry key `starport.reputation`, pinned). */}
          {reputationPricing && (
            <StatusBanner accent={reputationPricing.percentage < 0 ? 'info' : 'danger'} emoji="⚖️" title={reputationPricing.label} />
          )}
          <StarportDirectoryPanel starportName={starportInfo.name || 'Starport'} faction={starportInfo.faction} directory={directory} onVisitPlace={handleVisit} onServiceSelect={onServiceSelect} />
        </ScrollView>
      )}

      <RepairCompleteModal visible={!!repairResult} result={repairResult} onClose={() => setRepairResult(null)} />

      {/* Arrest-at-dock (factions §14): the seizure already committed server-
          side; dismissing reloads so the cleared warrant shows immediately. */}
      <ArrestModal
        visible={!!arrest}
        arrest={arrest}
        onDismiss={() => {
          setArrest(null);
          loadStarportData();
        }}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.BACKGROUND },
  scroll: { flex: 1 },
  body: { padding: SPACING.LG, paddingBottom: SPACING.XXL },
  flush: { padding: 0 },
});
