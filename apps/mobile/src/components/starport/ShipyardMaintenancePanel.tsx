import React, { useEffect, useState } from 'react';
import { repairShip, shipRename, shipyardDetectLimpets } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Field, FieldRow, KV, Note, Panel, PanelSection } from '../ui';
import type { ShipyardCtx } from './types';

// Paid Limpet Tracker detection sweep (#963) — flat 10k, removes all trackers,
// reveals who planted each one.
const LIMPET_DETECTION_COST = 10000;

/**
 * Maintenance (3.0 E4, registry key `shipyard.maintenance`, open). Rename
 * (ship.rename, fee off the wire) + Repair (ship.repair — shields AND hull,
 * hull spec §7) + Limpet detection sweep (#963), one Panel.
 */
export const ShipyardMaintenancePanel: React.FC<{ ctx: ShipyardCtx }> = ({ ctx }) => {
  const { starportId, shipInfo, busy, setBusy, surfaceFailure, reloadShipInfo, onRepaired } = ctx;
  const { refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [newShipName, setNewShipName] = useState(shipInfo?.name || '');
  useEffect(() => { setNewShipName(shipInfo?.name || ''); }, [shipInfo?.name]);

  const shields = shipInfo.stats?.shields || 0;
  // Repair restores shields AND hull (repos/ship.ts repairAtPort — hull spec
  // §7: port repair is the ONLY way hull comes back); fighters/torps are
  // consumables purchased separately.
  const repairMaxShields = (shipInfo.baseStats?.shields || 0) + (shipInfo.upgrades?.shields || 0) || 100;
  const shieldPercent = repairMaxShields > 0 ? Math.min(100, Math.round((shields / repairMaxShields) * 100)) : 100;
  const hull = shipInfo.stats?.hull ?? 0;
  const maxHull = shipInfo.baseStats?.hull ?? hull;
  const isDisabled = shipInfo.status === 'DISABLED';
  // v2.0.7: hull damage makes repair reachable too (shields-only gate left
  // hull-damaged ships with no way to repair).
  const needsRepair = isDisabled || shields < repairMaxShields || hull < maxHull;

  const handleRename = async () => {
    const name = newShipName.trim();
    if (!name || name.length < 3) { toast.error('Invalid Name', 'Ship name must be at least 3 characters.'); return; }
    if (name.length > 30) { toast.error('Invalid Name', 'Ship name must be 30 characters or less.'); return; }
    if (!shipInfo?.id) { toast.error('Error', 'Ship information not loaded.'); return; }
    setBusy(true);
    try {
      const response = await shipRename({ shipId: shipInfo.id, name });
      if (response.ok) {
        await refreshProfile();
        await reloadShipInfo(); // Reload ship info to show new name
        // v2.0.7: cost defensively — a missing field used to throw here and
        // report "Rename Failed" even though the rename succeeded.
        const cost = typeof response.data?.cost === 'number' ? response.data.cost : null;
        toast.success('Rename Complete', `Ship renamed to "${response.data?.name ?? name}"${cost != null ? ` — Cost: ${cost.toLocaleString()} credits` : ''}`);
      } else {
        surfaceFailure('Rename Failed', response, 'Unable to rename ship.');
      }
    } catch (err) {
      console.error('Rename error:', err);
      toast.error('Rename Failed', 'Unable to rename ship. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleRepair = async () => {
    if (!shipInfo?.status) { toast.error('Error', 'Ship information not loaded.'); return; }
    setBusy(true);
    try {
      const response = await repairShip({ repairType: 'shipyard', starportId });
      if (response.ok) {
        await refreshProfile();
        await reloadShipInfo(); // Reload ship info to show repaired status
        onRepaired(response.data ?? {});
      } else {
        surfaceFailure('Repair Failed', response, 'Unable to repair ship.');
      }
    } catch (err) {
      console.error('Repair error:', err);
      toast.error('Repair Failed', 'Unable to repair ship. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleDetectLimpets = () => {
    confirm({
      title: '🛰️ Limpet Detection Sweep',
      message: `Run a full detection sweep for ${LIMPET_DETECTION_COST.toLocaleString()} credits? It finds and scrubs every Limpet Tracker on your hull and reveals who planted them. The fee applies even if your hull is clean.`,
      confirmText: 'Run Sweep',
      onConfirm: async () => {
        setBusy(true);
        try {
          const response = await shipyardDetectLimpets();
          if (response.ok && response.data?.ok) {
            const swept = response.data.data?.swept || [];
            await refreshProfile();
            if (swept.length === 0) {
              toast.success('Sweep Complete', 'No trackers detected — your hull is clean.');
            } else {
              const lines = swept
                // pg reveals planter + plant sector only; legacy adds the ship class.
                .map((s: any) => `${s.planterName}${s.planterShipClass ? ` (${s.planterShipClass})` : ''} · planted Sector ${s.plantedSectorNum}`)
                .join('\n');
              toast.success(`Removed ${swept.length} Tracker${swept.length === 1 ? '' : 's'}`, lines);
            }
          } else {
            surfaceFailure('Sweep Failed', response, 'Unable to run detection sweep.');
          }
        } catch (err) {
          console.error('Limpet detection error:', err);
          toast.error('Sweep Failed', 'Unable to run detection sweep. Please try again.');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  return (
    <Panel title="Maintenance" emoji="🔧" value={needsRepair ? `Hull ${hull}/${maxHull}` : 'Ship ready'} accent={needsRepair ? 'attention' : 'info'} collapsible storageKey="shipyard.maintenance">
      <PanelSection title="🔧 Ship repair" />
      <KV label="Shields" value={`${shields} / ${repairMaxShields} (${shieldPercent}%)`} />
      <KV label="Hull" value={`${hull} / ${maxHull}`} />
      <KV label="Status" value={isDisabled ? '⚠️ DISABLED' : '✅ ' + (shipInfo.status || 'OK')} />
      <Note>Restores shields and hull. Fighters and torpedoes are restocked under Munitions.</Note>
      {needsRepair ? (
        <>
          {isDisabled && <Note tone="warn">⚠️ Ship is disabled and needs repairs</Note>}
          <Button label={busy ? 'Processing...' : 'Repair Ship'} onPress={() => void handleRepair()} disabled={busy} />
        </>
      ) : (
        <Note tone="ok">✅ Ship is in full condition</Note>
      )}

      <PanelSection title="✏️ Rename ship" />
      <KV label="Current name" value={shipInfo.name || 'Unknown'} />
      <FieldRow>
        <Field flex value={newShipName} onChangeText={setNewShipName} placeholder="Enter new name" editable={!busy} maxLength={30} />
        <Button block={false} style={{ marginTop: 0 }} label={busy ? 'Processing...' : 'Update Name'} onPress={() => void handleRename()} disabled={busy} />
      </FieldRow>
      {/* v2.0.7: the fee comes off the wire (shipyard catalog renameCost);
          1,000 is only the fallback while the catalog hasn't loaded. */}
      <Note>Cost: {(shipInfo.renameCost ?? 1000).toLocaleString()} credits</Note>

      <PanelSection title="🛰️ Limpet detection" />
      <Note>Scan your hull for enemy Limpet Trackers and scrub them off. Reveals who planted each one.</Note>
      <Note>Cost: {LIMPET_DETECTION_COST.toLocaleString()} credits (charged even if your hull is clean)</Note>
      <Button tone="ghost" label={busy ? 'Processing...' : 'Run Detection Sweep'} onPress={handleDetectLimpets} disabled={busy} />
    </Panel>
  );
};
