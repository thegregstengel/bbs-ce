import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { View, ScrollView, StyleSheet, ImageBackground, RefreshControl } from 'react-native';
import { useNetwork } from '../contexts/NetworkContext';
import { useToast } from '../contexts/ToastContext';
import { usePlayerProfile } from '../contexts/PlayerProfileContext';
import type { NPCEncounterData, SectorNote } from '../../services/seamTypes';
import { navMove, portRepair, navGetBeacons, navGetSectorNotes, planetLaunch, defenseContractVoid, portBuyIntel, portPriceBoard } from '../../services/actions';
import { isPg, trpc } from '../../services/backend';
import { subscribePresenceDirty } from '../../services/live';
import { sellsIntel } from '../../services/portDirectory';
import { getNavScreenData } from '../../services/screenData';
import { WarpPanel } from '../components/WarpPanel';
import { WhatNowCard, computeWhatNow } from '../components/help/WhatNowCard';
import { OnboardingChecklistCard } from '../components/help/OnboardingChecklistCard';
import { FirstTradeCard, FIRST_TRADE_CARD_MAX_LEVEL } from '../components/help/FirstTradeCard';
import { CaptainsLogCard } from '../components/help/CaptainsLogCard';
import { handleMissionNotifications } from '../utils/missionNotifications';
import { NPCEncounterModal } from '../components/npc/NPCEncounterModal';
import { NpcEngageModal } from '../components/npc/NpcEngageModal';
import { FederationScanModal } from '../components/npc/FederationScanModal';
import { PirateEncounterModal } from '../components/npc/PirateEncounterModal';
import { useGalaxy } from '../contexts/GalaxyContext';
import { useNavigation } from '../contexts/NavigationContext';
import { useCutscene } from '../contexts/CutsceneContext';
import { LayoutPanels, type PanelRenderers } from '../contexts/UiLayoutContext';
import { useCombat } from '../contexts/CombatContext';
import { usePort } from '../contexts/PortContext';
import { PlanetLandingScreen } from './PlanetLandingScreen';
import { StarportScreen } from './StarportScreen';
import { BattleStationModal } from '../components/combat/BattleStationModal';
import { PodChoiceModal } from '../components/combat/PodChoiceModal';
import { formatMineHit } from '../../services/mineHit';
import { TradingPostSubScreen } from '../components/station/TradingPostSubScreen';
import { ErrorState, LoadingState, Panel, Row, SegmentedTabs, StatusBanner } from '../components/ui';
import { SectorPanel } from '../components/nav/SectorPanel';
import { ContactsPanel } from '../components/nav/ContactsPanel';
import { MovePanel } from '../components/nav/MovePanel';
import { WormholesPanel } from '../components/nav/WormholesPanel';
import { BeaconsPanel, type PlayerBeacon, type SectorBeacon } from '../components/nav/BeaconsPanel';
import { DockTab, type DockStation } from '../components/nav/DockTab';
import { FavoritesSheet } from '../components/nav/FavoritesSheet';
import { PortSubScreenSwitch } from '../components/nav/PortSubScreenSwitch';
import type { POI, SectorData } from '../components/nav/types';
import { COLORS, SPACING } from '../theme';
import { ChartPanel } from '../components/chart/ChartPanel';
import { ChartScreen } from './ChartScreen';
import { chartStore } from '../../services/chart';
import type { ChartFilter, ChartSearchIndex } from '../utils/chart/search';
import type { ChartLayer } from '@bbs/contracts/schemas';
import { SectorDetail, type SectorDetailTarget } from '../components/chart/SectorDetail';
import type { PeekRow } from '../utils/chart/sectorFacts';
import type { ChartOverlay } from '../utils/chart/route';
import { useNavActions } from '../hooks/useNavActions';

/**
 * NavScreen (3.0 E2, #508) — the thin composer. Every Panel-sized unit lives
 * under components/nav/ (keyed for the E7/E8 registry); this file owns the
 * screen data, the move/warp/encounter plumbing, and the overlays. E11 leg 3:
 * every sector tap (chart, Contacts, Sector Peek) opens THE one SectorDetail
 * sheet, whose actions call the handlers here and in hooks/useNavActions.
 * Leg 4 (THE SWITCH): the STARNAV chart is the nav surface for everyone —
 * ScannerCard, the dense map, Explored Sectors, and Recent Sectors are
 * retired into it (procedures stay for 2.x clients). Favorites keep a
 * dedicated sheet (#585) with Warp — chart ★ filter remains as a map view.
 */

// Port services that swap into a store sub-screen (trigger the enter-store cut-scene)
// (research / priceboard are no longer stores — E11 leg 4 folds them into the chart.)
const STORE_SERVICES = [
  'trading', 'defense', 'banking', 'supplies',
  'blackMarket', 'blackmarket', 'tavern', 'upgrades',
];

// Hazard-effect display (shared by the move + warp arrival toasts).
const HAZARD_ICONS: Record<string, string> = {
  asteroid_field: '☄️', asteroid: '☄️',
  radiation_zone: '☢️', radiation: '☢️',
  minefield: '💥', mine: '💣', sector_defense: '🛡️',
};
const HAZARD_NAMES: Record<string, string> = {
  asteroid_field: 'Asteroid Field', asteroid: 'Asteroid Field',
  radiation_zone: 'Radiation Zone', radiation: 'Radiation Zone',
  minefield: 'Minefield', mine: 'Proximity Mines', sector_defense: 'Sector Defenses',
};

/** Damaging hazard hits → one toast body ("Asteroid Field in sector 412: -18 shields"). */
function formatHazardDamage(effects: any[]): string | null {
  const damaging = (effects || []).filter(
    (h: any) => h.effect !== 'avoided' && h.effect !== 'sensor_interference' && h.damage > 0
  );
  if (damaging.length === 0) return null;
  return damaging
    .map((h: any) => {
      const icon = HAZARD_ICONS[h.type] || '⚠️';
      const name = HAZARD_NAMES[h.type] || h.type;
      const where = h.sectorNumber != null ? ` in sector ${h.sectorNumber}` : '';
      return `${icon} ${name}${where}: -${h.damage} shields`;
    })
    .join(', ');
}

type NavTabId = 'nav' | 'port' | 'planet' | 'starport';

export const NavScreen: React.FC = () => {
  const { currentGalaxy, navRefreshKey, bumpShipRefresh } = useGalaxy();
  const { isConnected } = useNetwork();
  const { navigateToTab } = useNavigation();
  const { toast, confirm } = useToast();
  const { setIsCombatMode, setCombatPlayers } = useCombat();
  const {
    currentPort,
    availableServices,
    servicePricing,
    currentMode,
    setCurrentMode,
    loading: portLoading,
    error: portError,
    loadPortServices,
  } = usePort();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [sectorData, setSectorData] = useState<SectorData | null>(null);
  const [playerProfile, setPlayerProfile] = useState<any>(null);
  // The live, typed profile (player.me, refetched after every mutation) —
  // the first-hour cards read season stats from here (#427).
  const { playerProfile: liveProfile, refreshProfile } = usePlayerProfile();
  const [error, setError] = useState<string | null>(null);
  const [notInGalaxy, setNotInGalaxy] = useState<boolean>(false);
  // The Stations tab is RETIRED (3.0 E2): the Dock tab lists ports AND stations.
  const [activeTab, setActiveTab] = useState<NavTabId>('nav');
  const [, setPortLoaded] = useState(false);
  const [whatNowDismissed, setWhatNowDismissed] = useState(false); // #1231 NPE-2, per-session
  // Bumped after a siege so the port-control card (W2) re-reads the garrison.
  const [portControlKey, setPortControlKey] = useState(0);

  const [activeStation, setActiveStation] = useState<DockStation | null>(null);
  const [npcEncounter, setNpcEncounter] = useState<NPCEncounterData | null>(null);
  const [npcCombatResult, setNpcCombatResult] = useState<any | null>(null);
  const [myShipStats, setMyShipStats] = useState<{fighters: number; shields: number; torps: number; hull: number; maxHull: number; techUpgrades: any} | null>(null);
  const [defenseContractImmunityUntil, setDefenseContractImmunityUntil] = useState<Date | null>(null);

  // Battle Station state
  const [showBattleStationModal, setShowBattleStationModal] = useState(false);
  const [playersInSector, setPlayersInSector] = useState<any[]>([]);
  const [npcsInSector, setNpcsInSector] = useState<any[]>([]);
  const [pvpEnabled, setPvpEnabled] = useState(false);

  // Presence deltas (meta-social §2, pg only): a dirty ping for the current
  // sector refetches the presence list — the server applies cloak visibility.
  useEffect(() => {
    if (!isPg() || !sectorData?.sectorId) return;
    const here = Number(String(sectorData.sectorId).split('-').pop());
    return subscribePresenceDirty(async (delta) => {
      if (delta.sectorNumber !== here) return;
      try {
        const view: any = await trpc.live.presence.query();
        setPlayersInSector(
          (view.players ?? []).map((p: any) => ({
            id: p.playerId,
            gamerName: p.cloaked ? `${p.handle} ⬡` : p.handle,
            shipName: '',
            shipClass: '',
            alignment: 'neutral',
            online: true,
          }))
        );
      } catch {
        /* transient — the next composite load corrects it */
      }
    });
  }, [sectorData?.sectorId]);

  // Adjacent-sector peek (#372): one radius-1 scan answers every neighbor,
  // cached per origin sector so later peeks from here are free.
  const [peekCache, setPeekCache] = useState<{ origin: string; rows: PeekRow[]; hint: string | null } | null>(null);
  const [peekLoading, setPeekLoading] = useState(false);
  // THE one sector sheet (E11 leg 3) + what it draws on the chart.
  const [detail, setDetail] = useState<SectorDetailTarget | null>(null);
  const [chartOverlay, setChartOverlay] = useState<ChartOverlay | null>(null);
  const navActions = useNavActions();
  // Leaving the sector invalidates the sweep (a return trip re-scans) and
  // any planned route (it was plotted from the old sector).
  useEffect(() => {
    setPeekCache(null);
    setChartOverlay(null);
  }, [sectorData?.sectorId]);

  // "Buy the visit" (E11 leg 6, §9 Q1a): offered while docked where intel is
  // sold. The port hydrator carries each local port's catalog `services` +
  // the intel price — the same payload the Tavern / Research rows read —
  // fetched lazily (once per sector) the first time the sheet opens on
  // another sector here.
  const [intelHere, setIntelHere] = useState<{ sectorId: string; price: number | null } | null>(null);
  const sectorHasPort = ((sectorData?.pois?.ports?.length ?? 0) > 0) || ((sectorData?.pois?.starports?.length ?? 0) > 0);
  useEffect(() => {
    const sid = sectorData?.sectorId;
    if (!sid || !detail || !sectorHasPort) return;
    if (detail.number === Number(String(sid).split('-').pop())) return;
    if (intelHere?.sectorId === sid) return;
    let live = true;
    void (async () => {
      try {
        const port: any = await trpc.screens.port.query();
        const sold = (port.ports ?? []).some((p: any) => sellsIntel(p.services));
        if (live) setIntelHere({ sectorId: sid, price: sold ? Number(port.pricing?.intelCost ?? 0) || null : null });
      } catch {
        if (live) setIntelHere({ sectorId: sid, price: null });
      }
    })();
    return () => {
      live = false;
    };
  }, [detail, sectorData?.sectorId, sectorHasPort, intelHere?.sectorId]);
  const buyVisitSlot = intelHere && intelHere.sectorId === sectorData?.sectorId && intelHere.price != null ? { price: intelHere.price, available: true } : undefined;

  // THE STARNAV chart, full screen (E11). The filter / forced layers are what
  // the opener asked for (Favorites → ★ only; Exchange refresh → Ports on).
  const [chartOpen, setChartOpen] = useState(false);
  const [chartOpenWith, setChartOpenWith] = useState<{ filter: ChartFilter | null; layers?: ChartLayer[] }>({ filter: null });
  const openChart = useCallback((opts: { filter?: ChartFilter | null; layers?: ChartLayer[] } = {}) => {
    setChartOpenWith({ filter: opts.filter ?? null, ...(opts.layers ? { layers: opts.layers } : {}) });
    setChartOpen(true);
  }, []);

  // NPC interaction state
  const [engageNpc, setEngageNpc] = useState<any | null>(null);
  const [federationScanEncounter, setFederationScanEncounter] = useState<NPCEncounterData | null>(null);
  const [pirateEncounter, setPirateEncounter] = useState<NPCEncounterData | null>(null);

  // Encounter lock: prevents moves while a combat modal is active or animating out
  const encounterLockRef = useRef(false);
  const releaseEncounterLock = useCallback(() => {
    setTimeout(() => { encounterLockRef.current = false; }, 400);
  }, []);

  // Cut-scenes (issue #825): docking/landing scenes mask the newly-activated
  // tab's initial fetch via a deferred resolved by the child's onInitialLoad
  const { playCutscene } = useCutscene();
  const tabLoadResolveRef = useRef<(() => void) | null>(null);

  // Customs scan outcomes — ONE renderer for the move and warp paths. A clean
  // hold now pays standing, so the pass case is a real, visible result rather
  // than silence.
  const surfacePatrolScan = useCallback((scan: any) => {
    if (!scan) return;
    if (scan.caught) {
      toast.warning(
        'Patrol Scan',
        `A Federation patrol seized your contraband! ${scan.deviceUsed ? 'Your cloaking device was used.' : ''}`
      );
    } else if (scan.deviceUsed) {
      toast.info('Cloaking Device Used', 'A Federation patrol scanned your cargo — your cloaking device masked the contraband.');
    } else if (scan.alignmentAwarded > 0) {
      toast.success('Manifest Clear', `A Federation patrol scanned your holds and found nothing. +${scan.alignmentAwarded} standing.`);
    }
  }, [toast]);

  // Forced-combat ambush on warp interruption (#876): the backend already
  // resolved + committed the fight, so surface the result in the standard NPC
  // encounter modal (preResolvedCombat), gated by the same encounter lock as the
  // move path. No-op for ordinary (non-ambush) warps.
  const surfaceWarpEncounter = useCallback((data: any) => {
    // Environmental hazards: full roll at the destination, reduced-chance
    // rolls for hazard sectors warped THROUGH (each hit names its sector).
    const hazardMsg = formatHazardDamage(data?.hazardEffects || []);
    if (hazardMsg) {
      toast.warning('Hazard Damage', hazardMsg);
    }
    // Mines on arrival (#959). Reads the whole entry-trigger report — the old
    // copy said "shield damage" even when the hull was gone, and never
    // mentioned destruction at all.
    const warpMine = formatMineHit(data?.mineHit);
    if (warpMine) {
      if (warpMine.destroyed) toast.error(warpMine.title, warpMine.body);
      else toast.warning(warpMine.title, warpMine.body);
    }
    // (v1 "sector defenses" toast deleted 2026-08-04 — planet-sector-defense
    // spec §5.4. Nothing on the 2.0 wire ever set sectorDefenseDamage; mines
    // are the only entry-trigger ordnance and they report via mineDamage.)
    // Customs scans fire on warp arrivals too (the patrol contact below is the
    // same encounter row) — surface them exactly as the move path does.
    surfacePatrolScan(data?.patrolScanResult);
    // Arrival contacts: a resolved ambush goes to the recap modal, but a
    // NON-aggressive contact must raise its own modal or the pending combat row
    // silently expires unused. Mirrors the nav.move branch table.
    const enc = data?.npcEncounter;
    if (!enc) return;
    let openEncounterModal: (() => void) | null = null;
    if (data?.npcCombatResult) {
      openEncounterModal = () => {
        setNpcEncounter(enc);
        setNpcCombatResult(data.npcCombatResult);
      };
    } else if (enc.type === 'TRADER') {
      // Traders never pop — engage them from the sector list.
    } else if (enc.type === 'PATROL' && !enc.autoAggressive) {
      openEncounterModal = () => setFederationScanEncounter(enc);
    } else if (enc.type === 'PIRATE' && !enc.autoAggressive) {
      openEncounterModal = () => setPirateEncounter(enc);
    } else {
      openEncounterModal = () => {
        setNpcEncounter(enc);
        setNpcCombatResult(null);
      };
    }
    if (openEncounterModal) {
      encounterLockRef.current = true;
      const open = openEncounterModal;
      playCutscene('encounter-alert').then(open, open);
    }
  }, [playCutscene, toast, surfacePatrolScan]);
  const beginTabLoadMask = useCallback(() => {
    tabLoadResolveRef.current?.(); // settle any stale deferred
    return new Promise<void>(resolve => { tabLoadResolveRef.current = resolve; });
  }, []);
  const handleTabInitialLoad = useCallback(() => {
    tabLoadResolveRef.current?.();
    tabLoadResolveRef.current = null;
  }, []);

  const [visitedNeighborIds, setVisitedNeighborIds] = useState<Set<string>>(new Set());

  // Sector favorites & notes (#1240, QOL-4) — dedicated sheet with Warp (#585).
  const [sectorNotes, setSectorNotes] = useState<SectorNote[]>([]);
  const [savingNote, setSavingNote] = useState(false);
  const [favoritesModalVisible, setFavoritesModalVisible] = useState(false);
  const [favoriteTagFilter, setFavoriteTagFilter] = useState<string | null>(null);

  // Beacons state
  const [playerBeacons, setPlayerBeacons] = useState<PlayerBeacon[]>([]);
  const [sectorBeacons, setSectorBeacons] = useState<SectorBeacon[]>([]);

  // Trading posts come from `pois.tradingPosts`, their own list — in v2 a post
  // is a `trading_posts` row off a planet and never appears in `ports` (the
  // old `archetype === 'trading_post'` filter over ports matched nothing).
  const tradingPosts = useMemo<DockStation[]>(() => {
    const posts: any[] = (sectorData?.pois?.tradingPosts as any[]) ?? [];
    return posts.map((t) => ({
      id: t.id,
      planetId: t.planetId,
      name: t.name || 'Trading Post',
      type: 'trading_post',
      archetype: 'trading_post',
      level: t.level ?? 1,
      ownerHandle: t.ownerHandle ?? null,
      mine: t.mine ?? false,
      hasStock: t.hasStock ?? false,
    }));
  }, [sectorData]);

  /** The one starport row in this sector, if any. */
  const localStarport = useMemo(() => {
    const sp = (sectorData?.pois?.starports ?? [])[0];
    if (!sp) return null;
    const id = typeof sp === 'string' ? sp : sp?.id;
    const name = typeof sp === 'string' ? 'starport' : (sp?.name ?? 'starport');
    return id ? { id: String(id), name } : null;
  }, [sectorData]);

  /**
   * ONE DOCK, ONE DOOR. A starport is a `ports` ROW; subtracting the starport
   * rows here makes the Dock tab exactly the ports that are NOT starports (the
   * stardock in sector 0 used to produce both a Port tab and a Starport tab).
   */
  const dockablePorts = useMemo(() => {
    const starportIds = new Set(
      ((sectorData?.pois?.starports ?? []) as (string | POI)[])
        .map((sp) => (typeof sp === 'string' ? sp : sp?.id))
        .filter(Boolean) as string[]
    );
    return ((sectorData?.pois?.ports ?? []) as (string | POI)[]).filter((p) => {
      const id = typeof p === 'string' ? p : p?.id;
      return !!id && !starportIds.has(id);
    });
  }, [sectorData]);

  const availableTabs = useMemo(() => {
    const tabs: Array<{ id: NavTabId; label: string }> = [{ id: 'nav', label: 'Nav' }];
    // "Ports" = the natural ports AND the player Trading Posts (3.0 E2 — the
    // old Stations tab, whose only rows were posts, folds in here). Capitals = "Dock".
    if (dockablePorts.length > 0 || tradingPosts.length > 0) tabs.push({ id: 'port', label: 'Ports' });
    if ((sectorData?.pois?.planets?.length ?? 0) > 0) tabs.push({ id: 'planet', label: 'Planet' });
    if (localStarport) tabs.push({ id: 'starport', label: 'Dock' });
    return tabs;
  }, [sectorData, tradingPosts, dockablePorts, localStarport]);

  // Guard: reset to nav if activeTab points to a tab that no longer exists
  useEffect(() => {
    if (sectorData && activeTab !== 'nav' && !availableTabs.some(t => t.id === activeTab)) {
      setActiveTab('nav');
    }
  }, [availableTabs, activeTab, sectorData]);

  const loadScreenData = async (retryCount = 0) => {
    try {
      setLoading(true);
      setError(null);
      setNotInGalaxy(false);

      const response = await getNavScreenData({ sectorLimit: 8 });

      if (!response.ok) {
        setError(response.message || 'Failed to load nav data');
        return;
      }

      const { notInGalaxy: noGalaxy, player, sector, visitedNeighborIds: visited, playersInSector: players, pvpEnabled: pvp, error: sectorError } = response.data;

      if (player) {
        setPlayerProfile(player);
        // #412: the server's immunity window, so a relaunch still shows it.
        setDefenseContractImmunityUntil(player.pvpImmuneUntil ? new Date(player.pvpImmuneUntil) : null);
      }
      if (response.data?.ship) {
        setMyShipStats({
          fighters: response.data.ship.fighters || 0,
          shields: response.data.ship.shields || 0,
          torps: response.data.ship.torps || 0,
          hull: response.data.ship.hull || 0,
          maxHull: response.data.ship.maxHull || 0,
          techUpgrades: response.data.ship.techUpgrades || {},
        });
      }

      if (noGalaxy) {
        setNotInGalaxy(true);
        return;
      }

      // Handle ship/sector not found — retry if player just joined a galaxy
      if (!sector && player?.galaxyId && retryCount < 3) {
        console.log(`No sector yet — retrying (${retryCount + 1}/3)...`);
        setLoading(false);
        setTimeout(() => loadScreenData(retryCount + 1), 2000);
        return;
      }

      if (sectorError && !sector) {
        setError(sectorError);
        return;
      }

      setPvpEnabled(pvp ?? false);
      setPlayersInSector(players || []);
      setNpcsInSector(sector?.npcs || []);
      setVisitedNeighborIds(new Set(visited || []));

      if (sector) {
        setSectorData({ ...sector, players: players || [] });
      }

    } catch (err) {
      console.error('Error loading nav screen data:', err);
      setError('Failed to load sector data');
    } finally {
      setLoading(false);
    }
  };

  const onRefresh = async () => {
    setRefreshing(true);
    // Beacons are keyed on sectorId in their own effect, so a same-sector
    // pull-to-refresh wouldn't otherwise refetch them (#872).
    await Promise.all([loadScreenData(), loadBeacons()]);
    setRefreshing(false);
  };

  useEffect(() => {
    loadScreenData();
  }, []);

  // Sector favorites & notes (#1240) — load the player's noted/favorited
  // sectors. players/{uid}/sectorNotes is default-deny to clients, so this
  // goes through the navGetSectorNotes callable.
  const loadSectorNotes = useCallback(async () => {
    try {
      const res = await navGetSectorNotes();
      if (res?.ok) {
        setSectorNotes(res.data?.notes || []);
      }
    } catch (err) {
      console.error('Failed to load sector notes:', err);
    }
  }, []);

  useEffect(() => {
    loadSectorNotes();
  }, [loadSectorNotes, currentGalaxy?.galaxyId]);

  // Current sector's saved note (if any).
  const currentSectorNote = useMemo(
    () => sectorNotes.find((n) => n.sectorId === sectorData?.sectorId),
    [sectorNotes, sectorData?.sectorId]
  );

  // Persist a favorite/note change for the current sector, then refresh the list.
  const saveSectorNote = useCallback(
    async (favorite: boolean, note: string, tag?: string) => {
      if (!sectorData?.sectorId) return;
      setSavingNote(true);
      try {
        // THE note path (hooks/useNavActions) — handles the §8 NOTE_RATE_LIMITED wait.
        const saved = await navActions.saveNote(sectorData.sectorId, { favorite, note, ...(tag !== undefined ? { tag } : {}) });
        if (saved) await loadSectorNotes();
      } finally {
        setSavingNote(false);
      }
    },
    [sectorData?.sectorId, loadSectorNotes, navActions]
  );

  const favoriteSectors = useMemo(
    () => sectorNotes.filter((n) => n.favorite),
    [sectorNotes]
  );
  // The captain's tags with counts (#416) — the favorites filter chips.
  const favoriteTags = useMemo(() => {
    const counts = new Map<string, { tag: string; count: number }>();
    for (const f of favoriteSectors) {
      if (!f.tag) continue;
      const key = f.tag.toLowerCase();
      const row = counts.get(key) ?? { tag: f.tag, count: 0 };
      row.count += 1;
      counts.set(key, row);
    }
    return [...counts.values()].sort((a, b) => a.tag.localeCompare(b.tag));
  }, [favoriteSectors]);
  const visibleFavorites = useMemo(
    () =>
      favoriteTagFilter
        ? favoriteSectors.filter((f) => (f.tag ?? '').toLowerCase() === favoriteTagFilter.toLowerCase())
        : favoriteSectors,
    [favoriteSectors, favoriteTagFilter]
  );

  useEffect(() => {
    if (sectorData && !notInGalaxy) {
      // The chart diffs on every sector change (E11): `since` = the last
      // page's asOf, so a move costs one small page (+ the fresh sweep).
      void chartStore.refresh();
    }
  }, [sectorData?.sectorId]);

  // Load port services when the Dock OR starport tab is selected. The starport
  // surface renders the SAME catalog service cards (one dock, one door), and
  // the sub-screens they open read `currentPort` from PortContext — so the
  // starport tab has to bind the port too, using the starport's own row id.
  useEffect(() => {
    if (activeTab === 'starport' && localStarport) {
      loadPortServices(localStarport.id);
      setPortLoaded(true);
      return;
    }
    if (activeTab === 'port' && sectorData && dockablePorts.length > 0) {
      console.log('Dock tab activated, ports:', dockablePorts);
      // Skip player trading posts (#1081) and pick the first natural port. NO
      // `?? ports[0]` fallback: binding to an arbitrary port is the masking that
      // hid the galaxy-prefix outage — fall through to the `!portId` guard.
      const tpIds = new Set(tradingPosts.map((t) => t.id));
      const port = dockablePorts.find((p: any) => {
        const id = typeof p === 'string' ? p : p?.id;
        return id && !tpIds.has(id);
      });
      // Port can be either a string (ID) or an object with {id, name, type}
      const portId = typeof port === 'string' ? port : port?.id;
      console.log('First natural port:', port, 'id:', portId);

      if (!portId) {
        console.error('Port ID is undefined! Port:', port);
        setError('Unable to load port - invalid port data');
        return;
      }

      // pg port ids are plain uuids — send the id exactly as received (the v1
      // galaxy-prefix rewrite that lived here corrupted every id).
      loadPortServices(portId);
      setPortLoaded(true);
    }
  }, [activeTab, sectorData?.sectorId]);

  // Reset port state when leaving the Dock/starport tabs or changing sectors
  useEffect(() => {
    if (activeTab !== 'port' && activeTab !== 'starport') {
      setCurrentMode('menu');
      setPortLoaded(false);
    }
    // Refresh player profile when returning to nav tab to get updated ship status
    if (activeTab === 'nav') {
      loadScreenData();
    }
  }, [activeTab]);

  // Load player beacons
  const loadBeacons = async () => {
    try {
      const response = await navGetBeacons();
      if (response.ok && response.data?.data) {
        setPlayerBeacons(response.data.data.beacons || []);
        setSectorBeacons(response.data.data.sectorBeacons || []);
      }
    } catch (err) {
      console.error('Error loading beacons:', err);
    }
  };

  // Load beacons when sector data loads
  useEffect(() => {
    if (sectorData && !notInGalaxy) {
      loadBeacons();
    }
  }, [sectorData?.sectorId]);

  const chartGalaxyRef = useRef<string | undefined>(undefined);
  // Clear cached data when galaxy changes
  useEffect(() => {
    console.log('Galaxy changed, clearing cached sector data');
    setSectorData(null);
    setPlayerProfile(null);
    setError(null);
    setNotInGalaxy(false);
    setActiveTab('nav');
    setPlayerBeacons([]);
    setSectorBeacons([]);
    // The chart is per captain per galaxy: a real switch drops the old one
    // (the next sector load refreshes = a full first load).
    if (chartGalaxyRef.current !== undefined && chartGalaxyRef.current !== currentGalaxy?.galaxyId) chartStore.reset();
    chartGalaxyRef.current = currentGalaxy?.galaxyId;
    loadScreenData();
  }, [currentGalaxy?.galaxyId]);

  // Reload when a warp or external navigation event fires (e.g. ShipScreen warp)
  useEffect(() => {
    if (navRefreshKey > 0) {
      loadScreenData();
      loadBeacons(); // refresh beacons after cross-screen nav events too (#872)
    }
  }, [navRefreshKey]);

  const sectorNumOf = (id: string | undefined | null) => String(id ?? '').split('-').pop() || String(id ?? '');

  /** The chart diffs after any action from the sheet. */
  const refreshChart = useCallback(() => {
    void chartStore.refresh();
  }, []);

  /** Every chart tap (panel + full screen) opens THE one SectorDetail sheet. */
  const openChartSector = (sectorNumber: number) => setDetail({ number: sectorNumber });

  const chartSearchIndex = useMemo<ChartSearchIndex>(
    () => ({ notes: new Map(sectorNotes.filter((n) => n.note).map((n) => [Number(sectorNumOf(n.sectorId)), n.note])) }),
    [sectorNotes],
  );

  /**
   * Sector Peek (#372) — opens THE SectorDetail sheet on the neighbor; one
   * radius-1 scan (the shared nav.scan path) answers every neighbor, cached
   * per origin sector so later peeks from here are free.
   */
  const handlePeek = async (neighborId: string) => {
    const origin = sectorNumOf(sectorData?.sectorId);
    setDetail({ number: Number(sectorNumOf(neighborId)) });
    if (peekCache?.origin === origin) return; // already scanned from here — free
    setPeekLoading(true);
    try {
      const r = await navActions.scan(origin, 1, { quiet: true });
      if (r) {
        setPeekCache({ origin, rows: r.results ?? [], hint: r.sensors?.hint ?? null });
        loadScreenData(); // the scan spent turns — refresh the tank
        refreshChart(); // leg 1 upserts the scan rows
      }
    } finally {
      setPeekLoading(false);
    }
  };

  const handleMove = async (toSectorId: string) => {
    if (!sectorData || encounterLockRef.current) return;
    encounterLockRef.current = true;

    try {
      console.log('Attempting move:', {
        fromSectorId: sectorData.sectorId,
        toSectorId: toSectorId,
        neighbors: sectorData.neighbors,
        turnsRemaining: playerProfile?.turnsRemaining
      });

      const response = await navMove({
        fromSectorId: sectorData.sectorId,
        toSectorId: toSectorId
      });

      console.log('Move response:', response);

      if (response.ok) {
        // Optimistically update turn count so UI feels instant
        setPlayerProfile((prev: any) => ({
          ...prev,
          turnsRemaining: response.data.turnsRemaining,
        }));

        // Reset to nav tab since POIs may have changed in new sector
        setActiveTab('nav');

        // Handle mission notifications
        handleMissionNotifications(response.data.missionNotifications, toast);

        // Update NPCs in sector from move response (immediate, before full refresh)
        if (response.data.npcsInSector) {
          setNpcsInSector(response.data.npcsInSector);
        }

        // Check for NPC encounter — lock stays held when a modal opens
        let encounterModalOpened = false;
        let openEncounterModal: (() => void) | null = null;
        if (response.data.npcEncounter) {
          const enc = response.data.npcEncounter;
          if (enc.type === 'TRADER') {
            // Traders never trigger popup — they appear in sector silently
            // Player must use Engage button to interact
          } else if (enc.type === 'PATROL' && !enc.autoAggressive) {
            // Non-aggressive patrol → show Federation Scan Modal
            openEncounterModal = () => setFederationScanEncounter(enc);
            encounterModalOpened = true;
          } else if (enc.type === 'PIRATE' && !enc.autoAggressive) {
            // Non-aggressive pirate → show Pirate Encounter Modal
            openEncounterModal = () => setPirateEncounter(enc);
            encounterModalOpened = true;
          } else {
            // All other encounters → standard encounter modal
            openEncounterModal = () => {
              setNpcEncounter(enc);
              setNpcCombatResult(response.data.npcCombatResult || null);
            };
            encounterModalOpened = true;
          }
        }
        if (openEncounterModal) {
          // Alert cut-scene plays before the modal mounts (issue #825).
          // encounterLockRef stays held throughout — it is released only by
          // the modal's dismiss handlers (existing 400ms releaseEncounterLock),
          // so the lock flow is unchanged. With cut-scenes disabled this
          // resolves immediately and the modal opens as before.
          const openModal = openEncounterModal;
          playCutscene('encounter-alert').then(openModal, openModal);
        }
        if (!encounterModalOpened) {
          encounterLockRef.current = false;
        }

        // Mines on the MOVE path. This branch did not exist — walking into a
        // minefield fell through to the hazard toast below, which is why a
        // player reported being killed by "a hazard".
        const moveMine = formatMineHit(response.data.mineHit);
        if (moveMine) {
          setTimeout(() => {
            if (moveMine.destroyed) toast.error(moveMine.title, moveMine.body);
            else toast.warning(moveMine.title, moveMine.body);
          }, 400);
        }

        // Show hazard effects if any damage occurred
        if (response.data.hazardEffects?.length > 0) {
          const damageMsg = formatHazardDamage(response.data.hazardEffects);
          const notifications = response.data.hazardEffects.filter(
            (h: any) => h.effect === 'sensor_interference' || h.effect === 'system_disruption'
          );

          if (damageMsg) {
            setTimeout(() => {
              toast.warning('Hazard Damage', damageMsg);
            }, 500);
          } else if (notifications.length > 0) {
            const note = notifications[0];
            if (note.effect === 'sensor_interference') {
              // Subtle — no alert needed
            } else if (note.effect === 'system_disruption') {
              setTimeout(() => {
                // #1157: ion storms disrupt fighter systems; they do NOT take the
                // warp drive offline (that mechanic never existed).
                toast.warning('Ion Storm', 'Ion interference is disrupting your fighter systems in this sector.');
              }, 500);
            }
          }
        }

        // Check for patrol scan results (shared renderer with the warp path)
        surfacePatrolScan(response.data?.patrolScanResult);

        // Full refresh to get new sector, POIs, players in sector, recent sectors
        await loadScreenData();
      } else {
        console.error('Movement failed:', response);
        toast.error('Movement Failed', response.message || 'Unknown error');
        encounterLockRef.current = false;
      }
    } catch (err) {
      console.error('Move error:', err);
      toast.error('Movement Failed', 'Unable to move to sector');
      encounterLockRef.current = false;
    }
  };

  // #1035: removed the unreachable DeploymentModal chain (handleDeploymentOpen was
  // never called → the modal could never open, and handleDeploy/deployedMines fed
  // only that dead modal). Mines are deployed from the Ship screen bridge card.

  const getTraitsFromSector = (data: SectorData) => {
    const traits: string[] = [];

    // A starport IS a port row. Listing "Space Port" AND "Starport" described
    // the one building in sector 0 twice — the same duplication the merged
    // Station Directory removes. Only non-starport ports earn "Space Port".
    if (dockablePorts.length > 0) traits.push('Space Port');
    if (data.pois?.planets?.length > 0) traits.push('Planet');
    if (data.pois?.landmarks?.length > 0) traits.push('Landmark');
    if ((data.pois?.starports?.length ?? 0) > 0) traits.push('Starport');
    if ((data.wormholes?.length ?? 0) > 0) traits.push('🌀 Wormhole');
    if (data.players?.length > 0) traits.push(`${data.players.length} Player${data.players.length > 1 ? 's' : ''}`);
    if (data.npcs && data.npcs.length > 0) {
      const pirates = data.npcs.filter((n: any) => n.type === 'PIRATE').length;
      const traders = data.npcs.filter((n: any) => n.type === 'TRADER').length;
      const patrols = data.npcs.filter((n: any) => n.type === 'PATROL').length;
      if (pirates > 0) traits.push(`${pirates} Pirate${pirates > 1 ? 's' : ''}`);
      if (traders > 0) traits.push(`${traders} Trader${traders > 1 ? 's' : ''}`);
      if (patrols > 0) traits.push(`${patrols} Patrol${patrols > 1 ? 's' : ''}`);
    }
    if (data.hazards?.length > 0) {
      traits.push(...data.hazards.map(h => h.charAt(0).toUpperCase() + h.slice(1)));
    }
    return traits;
  };

  const handlePortServiceSelect = async (service: string) => {
    // The stores read `currentPort` from PortContext. At a starport the tap can
    // land before that bind settles — say so instead of opening an empty shop.
    if (!currentPort) {
      toast.info('One moment', 'Still docking — try that again in a second.');
      return;
    }
    // Short interior crossfade when entering a port store (issue #825).
    // Non-blocking: the store sub-screen mounts beneath the overlay.
    // The PortServiceMode is passed as the cutscene variant so the per-store
    // interior art is picked (#826); modes without a variant image fall back
    // to the default starport interior, which is fine.
    if (STORE_SERVICES.includes(service)) {
      // Mirror the service→mode mapping in the switch below.
      const serviceModeMap: Record<string, string> = {
        trading: 'trading',
        defense: 'defenseStation',
        banking: 'banking',
        supplies: 'supplies',
        blackMarket: 'blackmarket',
        blackmarket: 'blackmarket',
        tavern: 'tavern',
        upgrades: 'upgrades',
      };
      const variant = serviceModeMap[service];
      void playCutscene('enter-store', variant ? { captionCtx: { variant } } : undefined);
    }
    switch (service) {
      case 'trading':
        setCurrentMode('trading');
        break;
      case 'defense':
        setCurrentMode('defenseStation');
        break;
      // Battle station removed - PvP is now sector-based, accessed from NavScreen
      case 'banking':
        setCurrentMode('banking');
        break;
      case 'supplies':
        setCurrentMode('supplies');
        break;
      case 'blackMarket':
      case 'blackmarket':
        setCurrentMode('blackmarket');
        break;
      case 'tavern':
        setCurrentMode('tavern');
        break;
      case 'research':
      case 'information':
        // STARNAV §9 Q5: the Sector Database Query page retired into the
        // chart's search; the paid five-nearest intel buy stays, as this row.
        handleResearchIntel();
        break;
      case 'upgrades':
        setCurrentMode('upgrades');
        break;
      case 'priceboard':
        // §9 Q4/Q5: the Exchange IS the chart updater — the board writes
        // every visited port's prices onto the chart; the Ports layer shows them.
        void handlePriceBoardRefresh();
        break;
      case 'repair':
        handlePortRepair();
        break;
      default:
        toast.info('Coming Soon', `${service} will be available in a future update`);
        break;
    }
  };

  /**
   * Research Lab (E11 leg 4): the five-nearest intel buy, straight from the
   * Services row. The revealed sectors land on the chart (leg 1 writes them
   * at `poi`), so the receipt is the chart — opened on the new sectors.
   */
  const handleResearchIntel = () => {
    const price = servicePricing?.intelCost ?? null;
    confirm({
      title: 'Research Lab — buy intel',
      message: `${price ? `Pay ${price.toLocaleString()} cr` : 'Pay the intel price'} for the nearest uncharted sectors worth visiting? They are charted as visited (warp-ready) and drawn on your STARNAV chart.`,
      confirmText: 'Buy intel',
      onConfirm: async () => {
        const r = await portBuyIntel({ portId: currentPort?.id ?? '' });
        if (!r?.ok) {
          toast.error('Research Lab', r?.message || 'Unable to buy intel.');
          return;
        }
        const found: number[] = (r.data?.intel ?? []).map((i: any) => Number(i.sectorNumber)).filter((x: number) => Number.isFinite(x));
        const unique = [...new Set(found)];
        toast.success('Intel charted', unique.length > 0 ? `Sector${unique.length === 1 ? '' : 's'} ${unique.join(', ')} added to your chart.` : 'No uncharted sectors near here.');
        void refreshProfile();
        refreshChart();
        if (unique.length > 0) openChart();
      },
    });
  };

  /** Merchant Exchange (E11 leg 4): "Refresh prices from the board" → chart, Ports layer on. */
  const handlePriceBoardRefresh = async () => {
    const r = await portPriceBoard();
    if (!r?.ok) {
      toast.error('Price Board', r?.message || 'Unable to read the board.');
      return;
    }
    const n = Number(r.data?.ports?.length ?? 0);
    toast.success('Prices refreshed', n > 0 ? `${n} port${n === 1 ? '' : 's'} you've charted now show today's prices.${r.data?.truncated ? ` (the board lists the nearest ${r.data.maxPorts})` : ''}` : 'No charted ports on the board yet — visit some first.');
    await chartStore.refresh();
    openChart({ layers: ['ports'] });
  };

  const handlePortRepair = async () => {
    if (!currentPort?.id) {
      toast.error('Error', 'Port information not available');
      return;
    }
    try {
      const response = await portRepair({ portId: currentPort.id });
      if (response.ok) {
        if (response.data?.alreadyRepaired) {
          toast.info('No Repairs Needed', response.data.message);
        } else {
          // v2.0.7: repaired carries REAL deltas from the wire now (was
          // hardcoded zeros in the seam — the toast printed +0s). Only stats
          // that actually changed are listed; hull included (pg repairs hull).
          const { cost, repaired, fromBank } = response.data || {};
          const parts = [
            (repaired?.shields ?? 0) > 0 ? `Shields: +${repaired.shields}` : '',
            (repaired?.hull ?? 0) > 0 ? `Hull: +${repaired.hull}` : '',
            (repaired?.fighters ?? 0) > 0 ? `Fighters: +${repaired.fighters}` : '',
            (repaired?.torps ?? 0) > 0 ? `Torps: +${repaired.torps}` : '',
          ].filter(Boolean);
          let msg = `Ship fully repaired!${parts.length ? ` ${parts.join('  ')}` : ''} — Cost: ${cost?.toLocaleString()} cr`;
          if (fromBank > 0) msg += ` (${fromBank.toLocaleString()} cr from bank)`;
          toast.success('Repair Complete', msg);
          loadScreenData();
        }
      } else {
        toast.error('Repair Failed', response.message || 'Unable to repair ship.');
      }
    } catch (err) {
      toast.error('Repair Failed', 'Unable to repair ship. Please try again.');
    }
  };

  // #412: immunity blocks your own attacks and mines; contracts stack, so a
  // captain must be able to give it up — anywhere, no refund.
  const handleVoidImmunity = () => {
    confirm({
      title: 'Void Defense Contract?',
      message: 'Your combat immunity ends now — players and NPC ambushes can reach you again. No refund.',
      confirmText: 'Void',
      onConfirm: async () => {
        const r = await defenseContractVoid();
        if (r?.ok) {
          setDefenseContractImmunityUntil(null);
          toast.success('Contract Voided', r.data?.message ?? 'Immunity ended.');
        } else {
          toast.error('Void Failed', r?.message || 'Could not void the contract.');
        }
      },
    });
  };

  const handleBackToPortMenu = () => {
    setCurrentMode('menu');
    setIsCombatMode(false);
    setCombatPlayers([]);
  };

  // A player trading post you own isn't attackable (backend rejects it too, #1093).
  // Compare on the pg PLAYER row id; the `!!` guard keeps two absent ids from
  // reading as "mine". NOTE: on pg the sector view sends no port owner, so this
  // stays unreachable until that lands.
  const myPlayerId = (playerProfile as any)?.playerId;
  const isOwnTradingPost = !!myPlayerId
    && (currentPort as any)?.archetype === 'trading_post'
    && (currentPort as any)?.ownerPlayerId === myPlayerId;

  /** The port stores — ONE switch shared by the Dock tab and the Starport directory. */
  const renderPortSubScreen = () => {
    if (currentMode === 'menu') return null;
    return (
      <PortSubScreenSwitch
        mode={currentMode}
        currentPort={currentPort}
        onBack={handleBackToPortMenu}
        installedUpgrades={myShipStats?.techUpgrades}
        onUpgradeInstalled={(upgradeId) => {
          setMyShipStats(prev => prev ? {
            ...prev,
            techUpgrades: { ...prev.techUpgrades, [upgradeId]: true },
          } : prev);
        }}
        defenseImmunityUntil={defenseContractImmunityUntil}
        onVoidImmunity={handleVoidImmunity}
        onDefensePurchased={(immunityDate) => {
          if (immunityDate) setDefenseContractImmunityUntil(immunityDate);
          loadScreenData();
        }}
      />
    );
  };

  const renderDockTab = () => {
    // Render sub-screens when a service is selected
    if (currentMode !== 'menu') {
      const sub = renderPortSubScreen();
      if (sub) return sub;
    }

    // A player Trading Post's storefront (the old Stations sub-screen).
    if (activeStation) {
      // Posts are planet structures — shelf/buy key off the PLANET, and the
      // owner's refill/collect/upgrade controls live on that planet's
      // Trading Post tab. Only offer the jump when the sector's planet tab
      // actually resolves to this planet (it renders planets[0]).
      const postPlanetId = activeStation.planetId;
      const firstPlanet = sectorData?.pois?.planets?.[0];
      const firstPlanetId = typeof firstPlanet === 'string' ? firstPlanet : firstPlanet?.id;
      return (
        <TradingPostSubScreen
          planetId={String(postPlanetId ?? '')}
          stationName={activeStation.name}
          onBack={() => setActiveStation(null)}
          onManage={
            postPlanetId && firstPlanetId === postPlanetId
              ? () => { setActiveStation(null); setActiveTab('planet'); }
              : undefined
          }
        />
      );
    }

    return (
      <DockTab
        hasPort={dockablePorts.length > 0}
        portLoading={portLoading}
        portError={portError}
        currentPort={currentPort}
        availableServices={availableServices}
        onServiceSelect={handlePortServiceSelect}
        onOpenInformants={() => setCurrentMode('informants')}
        stations={tradingPosts}
        myPlayerId={myPlayerId}
        isPirate={playerProfile?.faction === 'Pirate'} // server-derived side
        onStationPress={(station) => {
          // Player Trading Posts are the only rows this list can hold. The
          // defense / repair / research arms keyed off `pois.stations`, which
          // the seam sends permanently empty, so they were unreachable.
          const kind = station.type.replace('_station', '').replace('_post', '');
          if (kind === 'trading') setActiveStation(station);
          else toast.info(station.name, `Station type: ${station.type}`);
        }}
        isOwnTradingPost={isOwnTradingPost}
        sectorTerritory={sectorData?.territory}
        portControlKey={portControlKey}
        onPortChanged={() => loadScreenData()}
        onAttacked={(destroyed) => {
          if (destroyed) setActiveTab('nav');
          setPortControlKey((k) => k + 1);
          loadScreenData();
        }}
      />
    );
  };

  const renderPlanetTab = () => {
    if (!sectorData?.pois?.planets?.length) return null;
    const planet = sectorData.pois.planets[0];

    // Planet can be either a string (ID) or an object with {id, name, type}
    const planetId = typeof planet === 'string' ? planet : planet?.id;
    const planetName = typeof planet === 'string' ? planet : planet?.name || 'Unknown Planet';

    if (!planetId) {
      return (
        <View style={styles.content}>
          <ErrorState message="Failed to load planet data" />
        </View>
      );
    }

    return <PlanetLandingScreen planetId={planetId} planetName={planetName} onInitialLoad={handleTabInitialLoad} />;
  };

  const renderNavTab = () => {
    if (loading) return <LoadingState panels={3} />;
    if (notInGalaxy) {
      return (
        <Panel title="Not in a galaxy yet" emoji="🌌" subtitle="Head to Settings to browse available seasons and join one to start exploring.">
          <Row emoji="🌌" title="Browse & Join a Galaxy" onPress={() => navigateToTab('settings')} />
        </Panel>
      );
    }
    if (error) return <ErrorState message={error} onRetry={() => loadScreenData()} retryLabel="Reload" />;
    if (!sectorData) return null;

    const moveDisabled = !isConnected || (playerProfile?.turnsRemaining || 0) < 1;
    const peekFree = peekCache?.origin === sectorNumOf(sectorData.sectorId);
    // NPE-2 (#1231): contextual next-best-action for new players — gated by
    // the same level the trade-run card uses (3.0 E2; it showed forever).
    const newPlayer = !!liveProfile && liveProfile.level <= FIRST_TRADE_CARD_MAX_LEVEL;
    const whatNow = newPlayer && !whatNowDismissed
      ? computeWhatNow({
          shipStatus: playerProfile?.ship?.status,
          turnsRemaining: playerProfile?.turnsRemaining,
          // Non-starport ports only: a stardock sector used to answer
          // "there's a port here — open the Port tab", naming a tab it
          // no longer has.
          portCount: dockablePorts.length,
          planetCount: sectorData.pois?.planets?.length ?? 0,
          starportCount: sectorData.pois?.starports?.length ?? 0,
        })
      : null;

    const navPanels: PanelRenderers = {
      // ── New-player band (hideable per E8) ──
      'nav.whatNow': () => (whatNow ? <WhatNowCard suggestion={whatNow} onDismiss={() => setWhatNowDismissed(true)} /> : null),
      // #427: the guided first loop — buy here, sell there, here's your
      // profit — through the levels where the #335 quitters stopped.
      'nav.firstTrade': () =>
        newPlayer && liveProfile ? (
          <FirstTradeCard
            refreshKey={`${sectorData.sectorId}|${liveProfile.credits}|${liveProfile.stats.tradesCompleted}`}
            profitableSells={liveProfile.stats.profitableSells}
            onOpenPort={() => {
              if (dockablePorts.length > 0) setActiveTab('port');
              else if (localStarport) setActiveTab('starport');
            }}
            onJump={(sectorNumber) => {
              const neighborId = (sectorData.neighbors || []).find(
                (id) => (id.split('-').pop() || id) === String(sectorNumber),
              );
              if (neighborId) void handleMove(neighborId);
              else toast.error('Not adjacent', `Sector ${sectorNumber} isn't a direct jump from here.`);
            }}
          />
        ) : null,
      // NPE-3 (#1232, fixed in #427): dismissible first-session checklist.
      // Steps auto-check from the season stats player.me carries, read
      // off the LIVE profile context (refetched after every action).
      'nav.onboarding': () =>
        liveProfile ? (
          <OnboardingChecklistCard
            sectorsExplored={liveProfile.stats.sectorsExplored}
            tradesCompleted={liveProfile.stats.tradesCompleted}
            profitableSells={liveProfile.stats.profitableSells}
            missionsCompleted={liveProfile.stats.missionsCompleted}
            level={liveProfile.level}
          />
        ) : null,
      // ── Sector ── (pinned)
      // TODO(3.0 E5): the ship status line (name · status · shields/hull)
      // that lived here is DELETED — the HeaderBar vitals redesign carries it.
      'nav.sector': () => (
        <SectorPanel
          sectorId={sectorData.sectorId}
          sectorName={sectorData.sectorName}
          territory={sectorData.territory}
          pvpEnabled={pvpEnabled}
          traits={getTraitsFromSector(sectorData)}
          landmarks={sectorData.pois?.landmarks ?? []}
          onLandmarkChanged={() => loadScreenData()}
          currentNote={currentSectorNote}
          savingNote={savingNote}
          onSaveNote={saveSectorNote}
          favoritesCount={favoriteSectors.length}
          onOpenFavorites={() => setFavoritesModalVisible(true)}
        />
      ),
      // ── Contacts (pinned) ──
      'nav.contacts': () => (
          <ContactsPanel
            players={playersInSector}
            npcs={npcsInSector}
            canEngagePlayers={pvpEnabled && sectorData.territory !== 'federation'}
            onEngagePlayers={() => setShowBattleStationModal(true)}
            onEngageNpc={(npc) => setEngageNpc(npc)}
            onOpenSector={() => setDetail({ number: Number(sectorNumOf(sectorData.sectorId)) })}
          />
      ),
      // ── STARNAV 2002 (locked: reorder yes, hide no) — THE chart (E11 leg 4) ──
      'nav.starnav': () => <ChartPanel onExpand={() => openChart()} onSectorPress={openChartSector} overlay={chartOverlay} />,
      // ── Move ── adjacent-sector MOVES (handleMove → nav.move, 1 turn each) (pinned)
      'nav.move': () => (
        <MovePanel
          neighbors={sectorData.neighbors || []}
          visitedNeighborIds={visitedNeighborIds}
          moveDisabled={moveDisabled}
          peekFree={peekFree}
          connected={isConnected}
          onMove={(id) => void handleMove(id)}
          onPeek={(id) => void handlePeek(id)}
        />
      ),
      // ── Warp Drive — moved from ShipScreen Bridge tab (issue #831) ──
      'nav.warp': () => (
        <WarpPanel
          ship={playerProfile?.ship}
          onWarpComplete={(data) => { loadScreenData(); surfaceWarpEncounter(data); }}
        />
      ),
      // Limpet Trackers moved to the Ship Bridge menu (#963).
      // ── Wormholes ──
      'nav.wormholes': () => <WormholesPanel wormholes={sectorData.wormholes ?? []} onTransited={() => loadScreenData()} />,
      // ── Beacons ──
      'nav.beacons': () => (
        <BeaconsPanel
          playerBeacons={playerBeacons}
          sectorBeacons={sectorBeacons}
          currentSectorId={sectorData.sectorId}
          warpInstalled={!!playerProfile?.ship?.warpDrive?.installed}
          onBeaconsChanged={(spentTurns) => {
            loadBeacons();
            if (spentTurns) loadScreenData();
          }}
          onWarped={(data) => {
            loadScreenData();
            loadBeacons();
            bumpShipRefresh();
            surfaceWarpEncounter(data);
          }}
        />
      ),
      // ── Captain's Log (#345): what levelling is FOR ──
      'nav.captainsLog': () => <CaptainsLogCard refreshKey={liveProfile?.xp ?? 0} />,
    };

    return (
      <>
        {/* ── Status banners (pinned, never hideable) ── */}
        {/* #407: landed ships vanish from everyone else's view, so the
            pilot needs a visible sign they're still parked. */}
        {sectorData.landedOn && (
          <StatusBanner
            accent="info"
            emoji="🪐"
            title={`Landed on ${sectorData.landedOn.planetName}`}
            detail="Hidden and protected from attack. Moving, warping, or attacking launches you."
            action={{
              label: 'Launch',
              onPress: async () => {
                const r = await planetLaunch();
                if (r?.ok === false) { toast.error('Launch failed', r.message || 'Could not launch'); return; }
                setSectorData((prev) => (prev ? { ...prev, landedOn: null } : prev));
              },
            }}
          />
        )}
        {defenseContractImmunityUntil && defenseContractImmunityUntil > new Date() && (
          <StatusBanner
            accent="federation"
            emoji="🛡️"
            title={`Immune until ${defenseContractImmunityUntil.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
            detail="No one can attack you — and you can't attack or lay mines."
            action={{ label: 'Void', onPress: handleVoidImmunity }}
          />
        )}

        {/* ── The panels, THROUGH the player's layout (3.0 E8, #514): order
            and hidden come from the record; each renderer keeps its own
            condition. STARNAV is the locked `nav.starnav` row (reorder yes,
            hide no); E11 rebuilds the surface behind the same key. ── */}
        <LayoutPanels tab="nav" renderers={navPanels} />

        {/* Scan UI and results moved to Ship screen Actions tab */}
      </>
    );
  };

  const hereNumber = Number(sectorNumOf(sectorData?.sectorId));
  const detailNote = detail ? sectorNotes.find((n) => sectorNumOf(n.sectorId) === String(detail.number)) : undefined;
  const sectorDetail = detail && sectorData ? (
    <SectorDetail
      target={detail}
      onClose={() => setDetail(null)}
      here={hereNumber}
      hereSectorId={sectorData.sectorId}
      neighbors={sectorData.neighbors || []}
      visitedNeighborIds={visitedNeighborIds}
      turns={playerProfile?.turnsRemaining || 0}
      connected={isConnected}
      warpInstalled={!!playerProfile?.ship?.warpDrive?.installed}
      tesseractInstalled={!!playerProfile?.ship?.tesseractDrive?.installed}
      wormholes={sectorData.wormholes ?? []}
      beaconsAboard={null}
      note={detailNote ?? null}
      peek={{
        loading: peekLoading,
        cached: peekCache?.origin === sectorNumOf(sectorData.sectorId),
        row: peekCache?.origin === sectorNumOf(sectorData.sectorId) ? peekCache.rows.find((r) => r.sectorId === String(detail.number)) ?? null : null,
        hint: peekCache?.hint ?? null,
      }}
      onMove={(sid) => {
        setChartOpen(false);
        void handleMove(sid);
      }}
      onPeek={(sid) => void handlePeek(sid)}
      onWarped={(data) => {
        setChartOpen(false);
        loadScreenData();
        surfaceWarpEncounter(data);
      }}
      buyVisit={buyVisitSlot}
      onChanged={(what) => {
        if (what === 'note') void loadSectorNotes();
        else if (what === 'intel') {
          // The buy spent wallet credits and marked the sector visited.
          void refreshProfile();
          loadScreenData();
        }
        else if (what === 'beacon') void loadBeacons();
        else {
          if (what === 'transit') setChartOpen(false);
          if (what === 'ordnance') bumpShipRefresh(); // the fight spent fighters / shields / hull
          loadScreenData();
        }
        refreshChart();
      }}
      overlay={chartOverlay}
      onOverlayChange={setChartOverlay}
    />
  ) : null;

  return (
    <ImageBackground
      source={require('../../assets/backgrounds/map-room.webp')}
      style={styles.backgroundImage}
      imageStyle={styles.backgroundImageStyle}
    >
    <View style={styles.container}>
      {/* Dynamic tab strip - only show when sector data is loaded */}
      {sectorData && !loading && !notInGalaxy && !error && availableTabs.length > 1 && (
        <SegmentedTabs
          tabs={availableTabs}
          active={activeTab}
          style={styles.tabs}
          onChange={(id) => {
            if (id !== 'port') setActiveStation(null);
            // Cut-scenes on first activation (issue #825): the overlay
            // masks the child screen's initial fetch via onInitialLoad
            if (id !== activeTab) {
              if (id === 'starport') {
                const name = localStarport?.name ?? 'starport';
                const loaded = beginTabLoadMask();
                void playCutscene('dock-starport', { captionCtx: { name }, awaitFn: () => loaded });
              } else if (id === 'planet') {
                const pl = sectorData?.pois?.planets?.[0];
                const name = (typeof pl === 'object' && pl?.name) ? pl.name : 'planet';
                const loaded = beginTabLoadMask();
                void playCutscene('planet-landing', { captionCtx: { name }, awaitFn: () => loaded });
              }
            }
            setActiveTab(id);
          }}
        />
      )}

      {/* Nav Tab Content */}
      {activeTab === 'nav' && (
        <ScrollView
          style={styles.content}
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.TEAL} />}
        >
          {renderNavTab()}
        </ScrollView>
      )}

      {/* Dock Tab Content (ports + stations) */}
      {activeTab === 'port' && sectorData && renderDockTab()}

      {/* Planet Tab Content */}
      {activeTab === 'planet' && sectorData && renderPlanetTab()}

      {/* Starport Tab Content — THE single surface for a starport archetype
          (one dock, one door). The Station Directory lists the catalog service
          cards alongside the starport-only places; tapping a service card sets
          `currentMode`, which swaps the directory out for that store here. */}
      {activeTab === 'starport' && sectorData && (() => {
        if (!localStarport) {
          return (
            <View style={styles.content}>
              <ErrorState message="Failed to load starport data" />
            </View>
          );
        }
        if (currentMode !== 'menu') {
          const sub = renderPortSubScreen();
          if (sub) return sub;
        }
        return (
          <StarportScreen
            starportId={localStarport.id}
            onBack={() => setActiveTab('nav')}
            onInitialLoad={handleTabInitialLoad}
            onServiceSelect={handlePortServiceSelect}
          />
        );
      })()}

      <NPCEncounterModal
        visible={!!npcEncounter}
        encounter={npcEncounter}
        preResolvedCombat={npcCombatResult}
        onDismiss={() => {
          setNpcEncounter(null);
          setNpcCombatResult(null);
          releaseEncounterLock();
        }}
        onCombatResult={() => {
          const handledId = npcEncounter?.npcId;
          setNpcEncounter(null);
          setNpcCombatResult(null);
          if (handledId) setNpcsInSector(prev => prev.filter(n => n.id !== handledId));
          loadScreenData();
          bumpShipRefresh();
          releaseEncounterLock();
        }}
      />

      <FederationScanModal
        visible={!!federationScanEncounter}
        encounter={federationScanEncounter}
        myShipStats={myShipStats}
        onDismiss={() => {
          setFederationScanEncounter(null);
          releaseEncounterLock();
        }}
        onActionComplete={() => {
          const handledId = federationScanEncounter?.npcId;
          setFederationScanEncounter(null);
          if (handledId) setNpcsInSector(prev => prev.filter(n => n.id !== handledId));
          loadScreenData();
          bumpShipRefresh();
          releaseEncounterLock();
        }}
      />

      <PirateEncounterModal
        visible={!!pirateEncounter}
        encounter={pirateEncounter}
        myShipStats={myShipStats}
        onDismiss={() => {
          setPirateEncounter(null);
          releaseEncounterLock();
        }}
        onActionComplete={() => {
          const handledId = pirateEncounter?.npcId;
          setPirateEncounter(null);
          if (handledId) setNpcsInSector(prev => prev.filter(n => n.id !== handledId));
          loadScreenData();
          bumpShipRefresh();
          releaseEncounterLock();
        }}
      />

      <NpcEngageModal
        visible={!!engageNpc}
        npc={engageNpc}
        myShipStats={myShipStats}
        onDismiss={() => setEngageNpc(null)}
        onActionComplete={() => {
          const handledId = engageNpc?.id;
          setEngageNpc(null);
          if (handledId) setNpcsInSector(prev => prev.filter(n => n.id !== handledId));
          loadScreenData();
          bumpShipRefresh();
        }}
      />

      <BattleStationModal
        visible={showBattleStationModal}
        onClose={() => setShowBattleStationModal(false)}
        currentSectorId={sectorData?.sectorId || ''}
        sectorFaction={sectorData?.territory}
        playersInSector={playersInSector}
        myShipStats={myShipStats}
        onRefresh={() => {
          loadScreenData();
          bumpShipRefresh(); // Signal ShipScreen to re-fetch (bounties may have changed)
        }}
      />

      {/* Escape-pod destination choice (hull spec §6): state-driven off
          playerState.podChoice — raised whenever a destroyed captain still
          has to pick Sector 0 vs their starbase. */}
      <PodChoiceModal
        visible={!!playerProfile?.podChoice}
        podChoice={playerProfile?.podChoice ?? null}
        onResolved={() => {
          loadScreenData();
          bumpShipRefresh();
        }}
      />

      {/* THE one sector sheet (E11 leg 3). While the full-screen chart is open
          it mounts INSIDE that modal so it stacks above the chart. */}
      {!chartOpen && sectorDetail}
      <ChartScreen
        visible={chartOpen}
        onClose={() => {
          setDetail(null);
          setChartOpen(false);
        }}
        onSectorPress={openChartSector}
        searchIndex={chartSearchIndex}
        chartOverlay={chartOverlay}
        overlay={chartOpen ? sectorDetail : null}
        initialFilter={chartOpenWith.filter}
        {...(chartOpenWith.layers ? { forceLayers: chartOpenWith.layers } : {})}
      />

      {/* Favorite sectors (#1240 / #585) — Warp without the chart-only flow. */}
      <FavoritesSheet
        visible={favoritesModalVisible}
        onClose={() => setFavoritesModalVisible(false)}
        favoriteSectors={favoriteSectors}
        favoriteTags={favoriteTags}
        favoriteTagFilter={favoriteTagFilter}
        onFilterChange={setFavoriteTagFilter}
        visibleFavorites={visibleFavorites}
        currentSectorId={sectorData?.sectorId}
        neighbors={sectorData?.neighbors || []}
        warpInstalled={!!playerProfile?.ship?.warpDrive?.installed}
        onMove={(sid) => void handleMove(sid)}
        onWarp={async (sid) => {
          const data = await navActions.executeWarp(sid, false, 'legacy');
          if (!data) return;
          setFavoritesModalVisible(false);
          loadScreenData();
          surfaceWarpEncounter(data);
        }}
        onOpenChart={() => {
          setFavoritesModalVisible(false);
          openChart({ filter: 'starred' });
        }}
      />

    </View>
    </ImageBackground>
  );
};

const styles = StyleSheet.create({
  backgroundImage: {
    flex: 1,
  },
  backgroundImageStyle: {
    opacity: 0.75,
  },
  container: {
    flex: 1,
    backgroundColor: 'rgba(10, 25, 47, 0.7)',
  },
  tabs: {
    marginHorizontal: SPACING.LG,
    marginTop: SPACING.SM,
    marginBottom: 0,
  },
  content: {
    flex: 1,
    padding: SPACING.LG,
  },
});
