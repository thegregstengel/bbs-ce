import React from 'react';
import { cargoVolumeOf, type CargoVolumes } from '../../utils/planetCargo';
import { KV, Note, Panel, Row } from '../ui';
import type { PlanetData } from './types';

/**
 * Planet Storage (3.0 E4, registry key `planet.storage`). Stored fuel /
 * organics / equipment, used/cap as the value, and the ONE "Transfer cargo"
 * row that opens the Transfer sheet (Deposit + Withdraw folded into it).
 * Corp policy honesty (#8): the backend blocks member deposits/withdrawals
 * per the C3 toggles — the row is disabled up front when BOTH directions are
 * blocked, and the note says which one is; the sheet greys the blocked side.
 */
export const PlanetStoragePanel: React.FC<{
  planet: PlanetData;
  shipCargoVolumes: CargoVolumes | null;
  onTransfer: () => void;
}> = ({ planet, shipCargoVolumes, onTransfer }) => {
  const used = cargoVolumeOf(planet.storage, shipCargoVolumes);
  const canDeposit = planet.storageDeposit ?? true;
  const canWithdraw = planet.storageWithdraw ?? true;
  return (
    <Panel title="Planet Storage" emoji="📦" value={`${used}/${planet.storageCap}`} collapsible storageKey="planet.storage">
      <KV label="Fuel" value={planet.storage.fuel} />
      <KV label="Organics" value={planet.storage.organics} />
      <KV label="Equipment" value={planet.storage.equipment} />
      {planet.canManage && (
        <>
          <Row
            emoji="🔁"
            title="Transfer cargo"
            detail="Move commodities between the planet and your ship"
            action={{ label: 'Transfer', onPress: onTransfer, disabled: !canDeposit && !canWithdraw }}
          />
          {(!canDeposit || !canWithdraw) && (
            <Note>
              🔒 Corp policy blocks member {!canDeposit && !canWithdraw ? 'deposits and withdrawals' : !canDeposit ? 'deposits' : 'withdrawals'} on this planet — ask your corp leadership to change the storage policy.
            </Note>
          )}
        </>
      )}
    </Panel>
  );
};

/** Ship Cargo (3.0 E4, registry key `planet.ship-cargo`) — what is aboard, holds used as the value. */
export const PlanetShipCargoPanel: React.FC<{
  shipCargo: { fuel: number; organics: number; equipment: number };
  shipCargoUsed: number;
  shipCargoCapacity: number;
}> = ({ shipCargo, shipCargoUsed, shipCargoCapacity }) => (
  <Panel title="Ship Cargo" emoji="🚀" value={`${shipCargoUsed}/${shipCargoCapacity}`} collapsible storageKey="planet.ship-cargo">
    <KV label="Fuel" value={shipCargo.fuel} />
    <KV label="Organics" value={shipCargo.organics} />
    <KV label="Equipment" value={shipCargo.equipment} />
  </Panel>
);
