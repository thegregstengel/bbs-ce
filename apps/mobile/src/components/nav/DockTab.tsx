// registry key: nav.dock (3.0 E2, #508) — the "Dock" tab: ports AND stations
// in one list (the Stations tab is RETIRED; player Trading Posts are Panels here).
import React, { useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { portAttack } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import type { PortInfo, PortService } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { SPACING, type AccentKey } from '../../theme';
import { LuxuryCard } from '../port/LuxuryCard';
import { PortControlCard } from '../port/PortControlCard';
import { PortStakeCard } from '../port/PortStakeCard';
import { ErrorState, LoadingState, Panel, Row } from '../ui';
import { LayoutPanels, type PanelRenderers } from '../../contexts/UiLayoutContext';

export interface DockStation {
  id: string;
  type: string;
  name: string;
  planetId?: string;
  archetype?: string;
  level?: number;
  ownerHandle?: string | null;
  mine?: boolean;
  hasStock?: boolean;
  ownerPlayerId?: string;
}

export interface DockTabProps {
  /** There is a natural (non-starport) port here — the Port half renders. */
  hasPort: boolean;
  portLoading: boolean;
  portError: string | null;
  currentPort: PortInfo | null;
  availableServices: PortService[];
  onServiceSelect: (service: string) => void;
  onOpenInformants: () => void;
  /** Player trading posts in the sector (the old Stations list). */
  stations: DockStation[];
  myPlayerId: string | undefined;
  isPirate: boolean;
  onStationPress: (station: DockStation) => void;
  /** The pg PLAYER row id compare that decides "your own post isn't attackable". */
  isOwnTradingPost: boolean;
  sectorTerritory: string | undefined;
  /** Bumped by the screen after a siege so the control/stake/luxury cards re-read. */
  portControlKey: number;
  onPortChanged: () => void;
  /** A siege resolved: `destroyed` sends the player back to the Nav sub-tab. */
  onAttacked: (destroyed: boolean) => void;
}

// Port attack (#811): mirrors backend ATTACKABLE_PORT_TYPES (siegeConfig.ts) — keep in sync.
// Includes pirate ports as of #885, black markets (the pirate-space port) as of #996,
// and player-owned trading posts as of #1093.
const ATTACKABLE_PORT_TYPES = ['depot', 'agri', 'tech', 'mining', 'research_port', 'pirate', 'blackmarket', 'trading_post'];

const STATION_ICON: Record<string, string> = { defense: '🛡️', trading: '💰', repair: '🔧', research: '🔬' };
const STATION_ACCENT: Record<string, AccentKey> = { defense: 'danger', trading: 'economy', repair: 'attention', research: 'legend' };
const stationKind = (type: string) => type.replace('_station', '').replace('_post', '');

export const DockTab: React.FC<DockTabProps> = ({
  hasPort,
  portLoading,
  portError,
  currentPort,
  availableServices,
  onServiceSelect,
  onOpenInformants,
  stations,
  myPlayerId,
  isPirate,
  onStationPress,
  isOwnTradingPost,
  sectorTerritory,
  portControlKey,
  onPortChanged,
  onAttacked,
}) => {
  const { toast, confirm } = useToast();
  const [attackingPort, setAttackingPort] = useState(false);

  if (hasPort && portLoading) {
    return (
      <ScrollView style={styles.content}>
        <LoadingState panels={3} />
      </ScrollView>
    );
  }

  if (hasPort && portError) {
    return (
      <ScrollView style={styles.content}>
        <ErrorState message={portError} />
      </ScrollView>
    );
  }

  const handleAttackPort = () => {
    if (!currentPort?.id) return;
    const territory = sectorTerritory || 'unincorporated';
    // Consequences key off the PORT's faction first (#951): attacking a pirate
    // port shifts you toward the Federation; raiding a commerce port pushes you
    // toward piracy, scaled by territory.
    // Pirate bases and black markets are both pirate-faction ports (#996).
    const isPiratePort = ['pirate', 'blackmarket'].includes((currentPort as any)?.archetype);
    // Player-owned trading post (#1093): the target is a player, not a faction —
    // no reputation/alignment shift, but the owner is notified and can retaliate.
    const isPlayerPort = (currentPort as any)?.archetype === 'trading_post';
    const consequences = isPlayerPort
      ? '👤 Player-owned trading post — consequences:\n• No faction or alignment shift\n• The owner is notified and gets a grudge bounty on your head\n• That bounty pays out to whoever kills you'
      : isPiratePort
      ? '🏴‍☠️ Pirate port — consequences:\n• Pirate reputation hit\n• Small alignment shift toward the Federation'
      : territory === 'federation'
        ? '🚨 FEDERATION SPACE — heavy consequences:\n• Large alignment shift toward pirate\n• Federation reputation hit\n• Automatic Federation bounty on your head'
        : '⚖️ Neutral space — consequences:\n• Moderate alignment shift toward pirate';
    const defense = (currentPort as any)?.defense;
    const defenseInfo = defense?.fighters != null ? `\n\nDefenses: ${defense.fighters} fighters` : '';
    confirm({
      title: 'Attack Port',
      message: `Lay siege to ${currentPort.name}?${defenseInfo}\n\n${consequences}\n\nIf you WIN: the garrison is halved and you skim credits. Break it to zero and, until the next 4h tick, you can CAPTURE the port for your corporation or RAZE it for loot.\nIf you LOSE: heavy fighter and shield losses that can spill into your hull.\n\nCost: 3 turns · 1 hour cooldown`,
      confirmText: 'Attack',
      destructive: true,
      onConfirm: async () => {
        setAttackingPort(true);
        try {
          const response = await portAttack({ portId: currentPort.id });
          if (response.ok) {
            const d = response.data || {};
            const bountyLine = d.bountyAmount > 0
              ? ` Federation bounty: +${d.bountyAmount.toLocaleString()} cr (total ${(d.bountyTotal ?? d.bountyAmount).toLocaleString()} cr).`
              : '';
            if (d.destroyed) {
              toast.success(
                '💥 Port Destroyed!',
                `${currentPort.name} has been wiped off the map! Salvaged ${(d.creditsLooted ?? 0).toLocaleString()} cr.${bountyLine}`
              );
            } else if (d.attackerWins) {
              toast.success(
                'Raid Successful',
                `Breached ${currentPort.name}! Defense: ${d.defenseBefore?.fighters ?? '?'} → ${d.defenseAfter?.fighters ?? '?'} fighters. Skimmed ${(d.creditsLooted ?? 0).toLocaleString()} cr. Your losses: ${d.attritionFighters ?? 0} fighters, ${d.attritionShields ?? 0} shields.${bountyLine}`
              );
            } else {
              toast.warning('Attack Repelled', `${currentPort.name}'s defenses held — you took heavy losses.${bountyLine}`);
            }
            if (d.message) toast.info('Garrison Broken', d.message);
            onAttacked(!!d.destroyed);
          } else {
            toast.error('Attack Failed', response.message || 'Could not attack port');
          }
        } catch (err: any) {
          toast.error('Error', err?.message || 'Attack failed');
        } finally {
          setAttackingPort(false);
        }
      },
    });
  };

  const attackable = !!currentPort && ATTACKABLE_PORT_TYPES.includes(currentPort.archetype) && !isOwnTradingPost;

  // The Dock's panels render THROUGH the player's layout (3.0 E8, #514).
  // `nav.dock` (pinned) is the port header + the ONE Services list; the
  // W2/W3 cards follow in the player's order. The sub-screen panels
  // (`port.hotCargo`, `port.bonds`, `port.blackMarket.*`, `bounty.*`) route
  // inside their own pages; `nav.dock.store` is the page switch itself.
  const dockPanels: PanelRenderers = {
    'nav.dock': () =>
      hasPort && currentPort ? (
        <>
          <Panel title={currentPort.name} emoji="🏪" value={`${currentPort.archetype} · ${currentPort.tier} tier`} accent="federation" />
          {/* ONE Services panel: compact rows, tap to open (the old ActionCard stack). */}
          <Panel title="Services" emoji="🛎️" value={availableServices.length + 1} panelKey="nav.dock">
            {availableServices.map((service) => (
              <Row
                key={service.service}
                emoji={service.icon}
                title={service.name}
                detail={service.description}
                value={service.service === 'trading' ? '1 turn' : 'free'}
                onPress={() => onServiceSelect(service.service)}
              />
            ))}
            {/* Port informants (#374): every live port's docks can be bought —
                not a catalog service, so it is offered at all of them. */}
            <Row
              emoji="🕵️"
              title="Informants"
              detail="Pay the dock crews to tell you who enters this sector — one named captain, or anyone — for a few hours."
              value="free"
              onPress={onOpenInformants}
            />
            {attackable && (
              <Row
                emoji="⚔️"
                title="Attack Port"
                detail={currentPort.archetype === 'trading_post'
                  ? "Lay siege to this player's trading post. Destroy its defenses and the post falls. The owner is notified and can retaliate."
                  : "Lay siege to this port's defenses. Destroy them completely and the port falls. Heavy faction consequences."}
                action={{ label: attackingPort ? 'Attacking…' : 'Attack · 3 turns', onPress: handleAttackPort, tone: 'danger', disabled: attackingPort }}
              />
            )}
          </Panel>
        </>
      ) : null,
    'port.control': () =>
      hasPort && isPg() && currentPort?.id && currentPort.archetype !== 'trading_post' ? (
        <PortControlCard portId={currentPort.id} portName={currentPort.name} refreshKey={portControlKey} onChanged={onPortChanged} />
      ) : null,
    'port.stake': () =>
      hasPort && isPg() && currentPort?.id && currentPort.archetype !== 'trading_post' ? (
        <PortStakeCard portId={currentPort.id} portName={currentPort.name} refreshKey={portControlKey} onChanged={onPortChanged} />
      ) : null,
    // W3 #380 — Luxury section: renders only where something is sold (black market / Stardock) or owned.
    'port.luxury': () =>
      hasPort && isPg() && currentPort?.id ? <LuxuryCard portId={currentPort.id} refreshKey={portControlKey} onChanged={onPortChanged} /> : null,
  };

  return (
    <ScrollView style={styles.content} showsVerticalScrollIndicator={false}>
      <LayoutPanels tab="dock" renderers={dockPanels} />

      {/* Stations (#1081): the sector's player Trading Posts. `mine` is the
          server's own verdict on the sector payload; the ownerPlayerId compare
          is the same pg PLAYER row id fix as isOwnTradingPost. */}
      {stations.map((station) => {
        const kind = stationKind(station.type);
        const isTradingPost = station.type === 'trading_post' || station.archetype === 'trading_post';
        const isMyPost = isTradingPost && (station.mine === true || (!!myPlayerId && station.ownerPlayerId === myPlayerId));
        const typeLabel = station.type.replace('_station', '').replace('_post', ' Post').replace('_', ' ').replace(/\b\w/g, (c: string) => c.toUpperCase());
        return (
          <Panel
            key={station.id}
            title={station.name}
            emoji={STATION_ICON[kind] ?? '🏭'}
            value={typeLabel}
            accent={STATION_ACCENT[kind] ?? 'info'}
            onPress={() => onStationPress(station)}
            subtitle={
              isTradingPost
                ? `🏪 Player Trading Post${isMyPost ? ' (Yours)' : ''}${station.ownerHandle && !isMyPost ? ` · ${station.ownerHandle}` : ''} · Level ${station.level ?? 1}${station.hasStock ? ' · Open for business' : ' · Shelves bare'}`
                : undefined
            }
            footer={isTradingPost && isPirate && !isMyPost ? "☠️ Rob the till from the planet's Trading Post tab." : undefined}
          />
        );
      })}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  content: { flex: 1, padding: SPACING.LG },
});
