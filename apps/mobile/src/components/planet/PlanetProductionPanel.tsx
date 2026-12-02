import React from 'react';
import { KV, Note, Panel, PanelSection } from '../ui';
import type { PlanetData } from './types';

/**
 * Production (3.0 E4, registry key `planet.production`). The old Production
 * TAB folded into Overview: next-cycle timing, storage headroom, daily output
 * (with per-tick), export income and the production factors — every number
 * off planetGetInfo (auto-collect: nothing to collect, so no button).
 */
export const PlanetProductionPanel: React.FC<{ planet: PlanetData }> = ({ planet }) => {
  // Parse nextTick - handles both ISO string and Firestore timestamp formats
  const nextProductionDate = planet.nextTick
    ? (typeof planet.nextTick === 'string' ? new Date(planet.nextTick) : new Date(planet.nextTick.seconds * 1000))
    : null;
  // Auto-collect (2026-09-22): the tick deposits every cycle straight into
  // planet storage — there is nothing to collect, so there is no button.
  const production = planet.production ?? null;
  const perDay = planet.dailyOutput?.perDay;
  const efficiency = ((planet.population / planet.populationCap) * 100).toFixed(0);

  return (
    <Panel
      title="Production"
      emoji="⚙️"
      subtitle="Each cycle lands in planet storage automatically"
      value={perDay ? `${(perDay.fuel + perDay.organics + perDay.equipment).toLocaleString()} / day` : undefined}
      collapsible
      storageKey="planet.production"
    >
      <KV label="Next cycle" value={nextProductionDate ? nextProductionDate.toLocaleString() : 'At the next 4-hour tick'} />
      {production && (
        <KV
          label="Storage"
          value={`${production.storageUsed.toLocaleString()}/${planet.storageCap.toLocaleString()} (${production.storageFree.toLocaleString()} free; a cycle needs ${production.perCycleVolume.toLocaleString()})`}
        />
      )}
      {production?.overflowNote ? <Note tone="warn">{production.overflowNote}</Note> : null}

      {planet.dailyOutput && (
        <>
          <PanelSection title="Daily output" />
          <KV label="Fuel" value={`${perDay?.fuel ?? '?'} / day  (${planet.dailyOutput.fuel} per tick)`} />
          <KV label="Organics" value={`${perDay?.organics ?? '?'} / day  (${planet.dailyOutput.organics} per tick)`} />
          <KV label="Equipment" value={`${perDay?.equipment ?? '?'} / day  (${planet.dailyOutput.equipment} per tick)`} />
          {/* Passive "automated exports" income (#886), from the backend
              source of truth (#1034) — no client-side rate that can drift. */}
          {(planet.exportIncomePerDay ?? 0) > 0 && (
            <Note tone="ok">
              Export income: {(planet.exportIncomePerDay ?? 0).toLocaleString()} cr / day ({(planet.exportIncomePerTick ?? 0).toLocaleString()} per tick, auto-banked)
            </Note>
          )}
        </>
      )}

      <PanelSection title="Production factors" />
      <KV label="Factory level" value={`${planet.structures.factory} (+${planet.structures.factory * 15}%)`} />
      <KV label="Population" value={`${planet.population}/${planet.populationCap} (${efficiency}% efficiency)`} />
    </Panel>
  );
};
