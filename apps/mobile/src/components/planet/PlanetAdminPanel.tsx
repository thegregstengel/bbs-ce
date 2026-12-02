import React, { useState } from 'react';
import { planetColonize, planetTransfer } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { useCorporation } from '../../contexts/CorporationContext';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Chips, Field, FieldRow, Note, Panel, PanelSection, Row } from '../ui';
import type { PlanetData, PlanetPanelProps } from './types';

export function adminVisibility(planet: PlanetData, isPlanetOwner: boolean) {
  const transfer = isPg() && isPlanetOwner;
  const colonize = !!planet.canManage;
  return { transfer, colonize, any: transfer || colonize };
}

/**
 * Admin (3.0 E4, registry key `planet.admin`, collapsed). Transfer Deed
 * (B3 corp-internal, owner-only, pg `planets.transfer`) as a danger row
 * action + Colonize (planetColonize — Mining Workers → population).
 */
export const PlanetAdminPanel: React.FC<PlanetPanelProps & { isPlanetOwner: boolean }> = ({ planetId, planet, isPlanetOwner, reloadPlanet, reloadShip }) => {
  const { playerProfile, refreshProfile } = usePlayerProfile();
  const { members: corpMembers } = useCorporation();
  const { toast, confirm } = useToast();
  const inventory = playerProfile?.inventory ?? { fighters: 0, workers: 0, beacons: 0, mines: 0, goodsCloakingDevices: 0 };
  const [transferTargetId, setTransferTargetId] = useState<string | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [colonizeCount, setColonizeCount] = useState('');
  const [deploying, setDeploying] = useState(false);
  const show = adminVisibility(planet, isPlanetOwner);
  if (!show.any) return null;

  const corpmates = corpMembers.filter((m: any) => m.playerId !== playerProfile?.playerId);

  // B3 corp-internal transfer (v2.0.7 #7): owner hands the deed to a corpmate.
  const handleTransferPlanet = () => {
    if (!transferTargetId) return;
    const target = corpMembers.find((m: any) => m.playerId === transferTargetId);
    if (!target) return;
    confirm({
      title: 'Transfer Planet',
      message: `Hand ${planet.name} to ${target.displayName}?\n\nEverything on it — structures, storage, garrison, population — transfers with the deed. Transfers stay inside your corporation and cannot be undone from this side.`,
      confirmText: 'Transfer',
      onConfirm: async () => {
        setTransferring(true);
        try {
          const resp = await planetTransfer({ planetId, targetPlayerId: transferTargetId });
          if (resp.ok) {
            toast.success('Deed Transferred', `${planet.name} now belongs to ${target.displayName}.`);
            setTransferTargetId(null);
            await reloadPlanet();
          } else {
            toast.error('Transfer Failed', resp.message || 'Could not transfer planet');
          }
        } catch (e: any) {
          toast.error('Error', e.message || 'Transfer failed');
        } finally {
          setTransferring(false);
        }
      },
    });
  };

  const colonize = async () => {
    const count = parseInt(colonizeCount);
    if (isNaN(count) || count <= 0) { toast.error('Error', 'Enter a valid number'); return; }
    setDeploying(true);
    try {
      const resp = await planetColonize({ planetId, workerCount: count });
      if (resp.ok) {
        toast.success('Colonized', `${resp.data?.deployed?.workers ?? count} workers settled. Population: ${resp.data?.newPopulation}/${resp.data?.populationCap}.`);
        setColonizeCount('');
        await reloadPlanet();
        await reloadShip();
        await refreshProfile(); // worker inventory changed
      } else {
        toast.error('Failed', resp.message || 'Could not colonize');
      }
    } catch (e: any) { toast.error('Error', e.message || 'Colonize failed'); }
    finally { setDeploying(false); }
  };

  return (
    <Panel title="Admin" emoji="📜" accent="attention" collapsible storageKey="planet.admin" defaultCollapsed>
      {show.colonize && (
        <>
          <PanelSection title="⛏️ Colonize" />
          <Note tone="body">
            Population: {planet.population} / {planet.populationCap} ({((planet.population / planet.populationCap) * 100).toFixed(0)}% production efficiency)
          </Note>
          {inventory.workers > 0 ? (
            <>
              <Note>Available: {inventory.workers} Mining Workers</Note>
              <FieldRow>
                <Field flex placeholder="How many to send" keyboardType="numeric" value={colonizeCount} onChangeText={setColonizeCount} />
                <Button block={false} style={{ marginTop: 0 }} label={deploying ? 'Sending…' : 'Colonize'} onPress={() => void colonize()} disabled={deploying} />
              </FieldRow>
            </>
          ) : (
            <Note>No Mining Workers in inventory. Hire workers at a starport.</Note>
          )}
        </>
      )}

      {/* Transfer the deed (v2.0.7 #7) — corpless owners see why it's off. */}
      {show.transfer && (
        <>
          <PanelSection title="📜 Transfer deed" />
          {playerProfile?.corpId ? (
            corpmates.length > 0 ? (
              <>
                <Note tone="body">Hand this planet to a corpmate. Everything on it transfers with the deed.</Note>
                <Chips options={corpmates.map((m: any) => ({ id: m.playerId as string, label: m.displayName as string }))} value={transferTargetId} onChange={(id) => setTransferTargetId(transferTargetId === id ? null : id)} />
                <Row
                  emoji="⚠️"
                  title="Transfer planet"
                  detail="Cannot be undone from this side"
                  action={{ label: transferring ? 'Transferring…' : 'Transfer', onPress: handleTransferPlanet, disabled: !transferTargetId || transferring, tone: 'danger' }}
                />
              </>
            ) : (
              <Note>No other members in your corporation yet — recruit a corpmate to hand off deeds.</Note>
            )
          ) : (
            <Note>Planet transfers are corp-internal — join a corporation to hand off deeds.</Note>
          )}
        </>
      )}
    </Panel>
  );
};
