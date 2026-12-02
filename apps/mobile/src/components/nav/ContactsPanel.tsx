// registry key: nav.contacts (3.0 E2, #508) — default open; hideable via Customize.
import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { COLORS, TEXT } from '../../theme';
import { PlayerTag } from '../PlayerTag';
import { EmptyState, Panel, PanelSection, Row } from '../ui';

export interface ContactsPanelProps {
  players: any[];
  npcs: any[];
  /** pvpEnabled && not federation space — players here can be engaged. */
  canEngagePlayers: boolean;
  onEngagePlayers: () => void;
  onEngageNpc: (npc: any) => void;
  /**
   * E11 leg 3: tapping a contact row opens THE SectorDetail sheet on the
   * sector it is in (always this one — Contacts lists the current sector).
   * Unset = rows are not pressable.
   */
  onOpenSector?: () => void;
}

const NPC_ICON: Record<string, string> = { PIRATE: '☠️', PATROL: '🛡️', TRADER: '🚚' };

/**
 * Contacts — every other ship in the sector, players and NPCs, on one row
 * style (merges the old "N Players In Sector" list + the NPC indicator stack).
 * Accent turns red when anyone here can shoot at you.
 */
export const ContactsPanel: React.FC<ContactsPanelProps> = ({ players, npcs, canEngagePlayers, onEngagePlayers, onEngageNpc, onOpenSector }) => {
  const hostile = (canEngagePlayers && players.length > 0) || npcs.some((n) => n.type === 'PIRATE');
  const count = players.length + npcs.length;

  return (
    <Panel title="Contacts" emoji="👥" value={count} accent={hostile ? 'danger' : 'info'} collapsible storageKey="nav.contacts">
      {count === 0 && <EmptyState text="No other ships in this sector." />}

      {players.length > 0 && <PanelSection title={`${players.length} player${players.length > 1 ? 's' : ''} in sector`} />}
      {players.map((player: any) => {
        const factionIcon = player.alignment === 'federation' ? '🛡️' : player.alignment === 'pirate' ? '☠️' : '⚖️';
        // online:false = ship in the sector, captain not connected — still
        // listed and targetable, just dimmed.
        const offline = player.online === false;
        return (
          <Row
            key={player.id}
            emoji={factionIcon}
            title={player.gamerName}
            titleNode={
              <PlayerTag
                name={player.gamerName}
                shipName={player.shipName}
                shipClass={player.shipClass}
                alignment={player.alignment}
                variant="full"
                nameStyle={styles.playerName}
              />
            }
            detail={offline ? '○ offline' : undefined}
            muted={offline}
            onPress={onOpenSector}
            value={canEngagePlayers ? undefined : <Text style={styles.safe}>safe</Text>}
            action={canEngagePlayers ? { label: 'Engage', onPress: onEngagePlayers, tone: 'danger' } : undefined}
          />
        );
      })}

      {npcs.length > 0 && <PanelSection title={`${npcs.length} NPC${npcs.length > 1 ? 's' : ''}`} />}
      {npcs.map((npc: any) => (
        <Row
          key={npc.id}
          pill={NPC_ICON[npc.type] ?? '👾'}
          pillTone="dim"
          title={`${npc.name} (T${npc.tier})`}
          detail={`F:${npc.fighters} S:${npc.shields} T:${npc.torpedoes}`}
          onPress={onOpenSector}
          action={{ label: 'Engage', onPress: () => onEngageNpc(npc), tone: npc.type === 'PIRATE' ? 'danger' : 'primary' }}
        />
      ))}
    </Panel>
  );
};

const styles = StyleSheet.create({
  playerName: { ...TEXT.ROW_TITLE },
  safe: { ...TEXT.DIM, color: COLORS.TEXT_SECONDARY, marginLeft: 8 },
});
