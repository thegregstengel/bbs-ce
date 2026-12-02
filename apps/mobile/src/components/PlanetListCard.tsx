import React, { useState, useCallback, useEffect } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, StyleProp, ViewStyle } from 'react-native';
import { navWarp, planetGetOwned } from '../../services/actions';
import { useCutscene } from '../contexts/CutsceneContext';
import { useGalaxy } from '../contexts/GalaxyContext';
import { usePlayerProfile } from '../contexts/PlayerProfileContext';
import { useToast } from '../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../theme';
import { Collapsible, EmptyState, Row, useCollapsed } from './ui';

interface OwnedPlanet {
  id: string;
  name: string | null;
  sectorId: string;
  sectorNumber: number;
  structures: { warehouse: number; habitat: number; factory: number; shield: number };
  garrison: { fighters: number; fightersCap: number };
  population: number;
  populationCap: number;
  storage: { fuel: number; organics: number; equipment: number };
  storageTotal: number;
  storageCap: number;
  truceUntil?: string;
  /** #584 — viewer has personally visited this sector. */
  visited?: boolean;
}

interface PlanetListCardProps {
  scope: 'player' | 'corp';
  /** Optional style override merged onto the section container. */
  style?: StyleProp<ViewStyle>;
  /** Remembered fold state (3.0 Collapsible); defaults by scope. */
  storageKey?: string;
  /** Reports the planet count once loaded — the host Panel shows it as its value. */
  onCount?: (count: number) => void;
  /** No fold of its own: the host Panel is the fold, so load on mount and render the list bare. */
  bare?: boolean;
}

/**
 * Planet inventory (UI pattern 2) — a Collapsible section inside the Ship ›
 * Stats › Holdings panel (player scope) and the Corps › Corp Planets panel
 * (corp scope). Collapsed = count summary; expanded = the list, refreshed on
 * every expand. One shared component for both scopes.
 *
 * Corp scope (#584): sector pills use StarNav CONTROL explored/unexplored
 * colours; Warp on a row uses the corp planet as a shared nav buoy (no
 * prior visit required — server gate in nav.checkWarpDestination).
 */
export const PlanetListCard: React.FC<PlanetListCardProps> = ({ scope, style, storageKey, onCount, bare = false }) => {
  const key = storageKey ?? (scope === 'player' ? 'ship.holdings.planets' : 'corps.planets');
  const [stored, setCollapsed] = useCollapsed(key, true);
  const collapsed = bare ? false : stored;
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [planets, setPlanets] = useState<OwnedPlanet[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [warpingId, setWarpingId] = useState<string | null>(null);
  const { toast, confirm } = useToast();
  const { playCutscene } = useCutscene();
  const { bumpNavRefresh } = useGalaxy();
  const { playerProfile } = usePlayerProfile();
  const here = playerProfile?.sectorNumber;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await planetGetOwned({ scope });
      if (resp?.ok) {
        const rows: OwnedPlanet[] = resp.data?.planets || [];
        setPlanets(rows);
        setLoaded(true);
        onCount?.(rows.length);
      } else {
        setError(resp?.error?.message || resp?.message || 'Failed to load planets');
      }
    } catch (e) {
      console.error('PlanetListCard load error:', e);
      setError('Failed to load planets');
    }
    setLoading(false);
  }, [scope, onCount]);

  // Refresh on every expand (and on mount when remembered open).
  useEffect(() => {
    if (!collapsed) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed]);

  const warpToCorpPlanet = (p: OwnedPlanet) =>
    confirm({
      title: p.visited ? 'Warp to Corp Planet' : 'Warp via Corp Buoy',
      message: p.visited
        ? `Warp to ${p.name || 'Unnamed Planet'} in sector ${p.sectorNumber}? This uses turns based on distance.`
        : `You have not visited sector ${p.sectorNumber}. Your corporation's planet there acts as a shared nav buoy — warp anyway? This uses turns based on distance.`,
      confirmText: 'Warp',
      onConfirm: async () => {
        try {
          setWarpingId(p.id);
          const warpCall = navWarp({ destinationSectorId: String(p.sectorNumber), source: 'legacy' });
          await playCutscene('warp', {
            captionCtx: { dest: String(p.sectorNumber) },
            awaitFn: () => warpCall,
          });
          const response = await warpCall;
          if (response.ok) {
            const { distance, turnCost, interrupted, hopsCompleted, totalHops } = response.data;
            if (interrupted) {
              toast.warning('Warp Interrupted', `Warp interrupted after ${hopsCompleted}/${totalHops} hops!`);
            } else {
              toast.success('Warp Complete', `Arrived at sector ${p.sectorNumber} — ${distance} sectors (${turnCost} turns).`);
            }
            // #615 — Nav/Dock/Planet read sectorData from NavScreen; without a
            // bump they stay on the pre-warp sector until the Nav tab reloads.
            bumpNavRefresh();
            void load();
          } else {
            toast.error('Warp Failed', response.message || 'Unable to warp to corp planet');
          }
        } catch {
          toast.error('Warp Failed', 'Unable to warp to corp planet');
        } finally {
          setWarpingId(null);
        }
      },
    });

  const title = scope === 'player' ? '🪐 My Planets' : '🪐 Corp Planets';
  const summary = !loaded ? 'Tap to view' : `${planets.length} planet${planets.length === 1 ? '' : 's'}`;

  return (
    <View style={style}>
      <Collapsible
        header={
          <View style={styles.header}>
            <Text style={styles.title}>{title}</Text>
            <Text style={styles.summary}>{summary}</Text>
          </View>
        }
        collapsed={collapsed}
        onToggle={setCollapsed}
        disabled={bare}
        headerStyle={bare ? styles.hidden : undefined}
        accessibilityLabel={`${title} — ${collapsed ? 'expand' : 'collapse'}`}
      >
        {loading ? (
          <ActivityIndicator size="small" color={COLORS.TEAL} style={styles.loader} />
        ) : error ? (
          <Row title={error} detail="Tap to retry" onPress={load} />
        ) : planets.length === 0 ? (
          <EmptyState
            text={scope === 'player' ? 'You don’t own any planets yet. Claim one from a sector you’re visiting.' : 'Your corporation doesn’t own any planets yet.'}
          />
        ) : (
          <>
            {planets.map((p) => {
              const s = p.structures || { warehouse: 0, habitat: 0, factory: 0, shield: 0 };
              const truceActive = p.truceUntil && new Date(p.truceUntil) > new Date();
              const visited = p.visited === true;
              // Corp list (#584): CONTROL explored/unexplored. Player list keeps teal.
              const pillTone =
                scope === 'corp' ? (visited ? 'explored' : 'unexplored') : 'teal';
              const canWarp = scope === 'corp' && typeof here === 'number' && here !== p.sectorNumber;
              const busy = warpingId === p.id;
              return (
                <Row
                  key={p.id}
                  pill={`S${p.sectorNumber}`}
                  pillTone={pillTone}
                  title={p.name || 'Unnamed Planet'}
                  detail={
                    `🏗 W${s.warehouse} H${s.habitat} F${s.factory} S${s.shield}   ⚔️ ${(p.garrison?.fighters || 0).toLocaleString()} fighters\n` +
                    `👥 ${(p.population || 0).toLocaleString()}/${(p.populationCap || 0).toLocaleString()}   📦 ${(p.storageTotal || 0).toLocaleString()}/${(p.storageCap || 0).toLocaleString()}` +
                    (truceActive ? '   🕊 Truce' : '') +
                    (scope === 'corp' && !visited ? '   · unexplored' : '')
                  }
                  action={
                    canWarp
                      ? { label: busy ? 'Warping…' : 'Warp', onPress: () => warpToCorpPlanet(p), disabled: busy }
                      : undefined
                  }
                />
              );
            })}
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
  hidden: { display: 'none' },
});

export default PlanetListCard;
