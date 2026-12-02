import React, { useMemo, useState } from 'react';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { LoadingState, Note, Panel, SegmentedTabs, StatGrid, SubScreen } from '../ui';
import { hullStatCells, type ShipCatalogEntry } from './types';

const EPIC = '__epic__';

/**
 * Ship Catalog (#998) on the SubScreen shell (3.0 E4) — every class with
 * full specs and lock/availability against the player, one faction per
 * chip (SegmentedTabs), epic hulls (grant-only, "???" until someone earns
 * one) on their own chip. Replaces the RAW full-screen modal.
 */
export const ShipCatalogPage: React.FC<{
  shipCatalog: ShipCatalogEntry[];
  loading: boolean;
  stockedHere: Set<string>;
  onBack: () => void;
}> = ({ shipCatalog, loading, stockedHere, onBack }) => {
  const { playerProfile: profile } = usePlayerProfile();
  const playerXP = profile?.xp || 0;

  const { byFaction, factions, epicShips } = useMemo(() => {
    const epicShips = shipCatalog.filter((s) => s.epic);
    const byFaction: Record<string, ShipCatalogEntry[]> = {};
    shipCatalog.filter((s) => !s.epic).forEach((s) => {
      const f = s.faction || 'Other';
      (byFaction[f] ||= []).push(s);
    });
    Object.keys(byFaction).forEach((f) => byFaction[f].sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.role.localeCompare(b.role))));
    return { byFaction, factions: Object.keys(byFaction).sort(), epicShips };
  }, [shipCatalog]);

  const [faction, setFaction] = useState<string>('');
  const active = faction && (byFaction[faction] || faction === EPIC) ? faction : factions[0] ?? EPIC;
  const tabs = [...factions.map((f) => ({ id: f, label: f })), ...(epicShips.length > 0 ? [{ id: EPIC, label: '⚜️ Epic' }] : [])];

  return (
    <SubScreen title="Ship Catalog" emoji="📖" subtitle={`All ${shipCatalog.length} classes • specs are base → max upgradeable`} onBack={onBack} backLabel="Ship Sales">
      {loading && shipCatalog.length === 0 ? (
        <LoadingState panels={3} />
      ) : (
        <>
          <SegmentedTabs variant="chips" tabs={tabs} active={active} onChange={setFaction} />
          {active === EPIC ? (
            <>
              <Note tone="gold">⚜️ Epic — Commissioned for the Impossible</Note>
              <Note>Never sold. Each is granted once per season by an epic ladder on the Missions tab.</Note>
              {epicShips.map((ship, i) => {
                const revealed = ship.revealed !== false;
                return (
                  <Panel key={ship.classKey || `epic-${i}`} title={revealed ? ship.name : '???'} emoji="⚜️" accent="attention" value="Earn only" subtitle={revealed ? `Tier ${ship.tier} • ${ship.role} • ${ship.special}` : 'Unknown silhouette • earn it to reveal it'} style={!revealed ? { opacity: 0.6 } : undefined}>
                    {revealed && <StatGrid cells={[...hullStatCells(ship), { value: '—', label: 'Not for sale' }]} />}
                  </Panel>
                );
              })}
            </>
          ) : (
            (byFaction[active] ?? []).map((ship) => {
              const locked = playerXP < ship.xpRequired;
              const inStock = stockedHere.has(ship.classKey);
              return (
                <Panel
                  key={ship.classKey}
                  title={ship.name}
                  emoji="🛸"
                  accent={inStock ? 'economy' : locked ? 'none' : 'info'}
                  value={`${ship.cost.toLocaleString()} cr`}
                  subtitle={`Tier ${ship.tier} • ${ship.role} • ${ship.special}`}
                  collapsible
                  storageKey={`catalog.${ship.classKey}`}
                  defaultCollapsed={locked}
                  style={locked ? { opacity: 0.7 } : undefined}
                >
                  {inStock && <Note tone="ok">In stock here</Note>}
                  {locked ? (
                    <Note tone="warn">🔒 {ship.unlock && ship.unlock.value > 1 ? `${ship.unlock.label} · ` : ''}{ship.xpRequired.toLocaleString()} XP</Note>
                  ) : ship.xpRequired > 0 ? (
                    <Note tone="ok">✓ Unlocked</Note>
                  ) : null}
                  <StatGrid cells={hullStatCells(ship)} />
                </Panel>
              );
            })
          )}
        </>
      )}
    </SubScreen>
  );
};
