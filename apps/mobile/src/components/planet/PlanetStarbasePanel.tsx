import React, { useEffect, useState } from 'react';
import { planetBuildStarbase, planetStarbaseVault } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { HangarPanel } from '../ship/HangarPanel';
import { Button, Chips, Field, FieldRow, KV, Note, Panel, PanelSection } from '../ui';
import { allStructuresMaxed } from './PlanetInfrastructurePanel';
import type { PlanetPanelProps } from './types';

/**
 * Starbase (3.0 E4, registry key `planet.starbase`, collapsed). Owner-only:
 * buildStarbase/starbaseVault are gated on ownerId === uid server-side, so
 * corp officers (canManage) must NOT see this UI (#1083). Build prerequisite
 * (#898) → credit vault → item vault → the owner's Hangar (#900, gap #34),
 * all in-sector ops hidden out of sector rather than offered dead.
 * pg (item 23): vault balances + the consumables catalog ride the starbase
 * read model (`starbaseInfo`); legacy carries them on planetGetInfo.
 */
export const PlanetStarbasePanel: React.FC<PlanetPanelProps & { starbaseInfo: any | null }> = ({ planetId, planet, starbaseInfo, reloadPlanet }) => {
  const { refreshProfile } = usePlayerProfile();
  const { toast } = useToast();
  const [buildingStarbase, setBuildingStarbase] = useState(false);
  const [vaultCreditAmount, setVaultCreditAmount] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultItemKey, setVaultItemKey] = useState('beacons');
  const [vaultItemAmount, setVaultItemAmount] = useState('');
  const [vaultItemBusy, setVaultItemBusy] = useState(false);

  // Keep the selected vault item on the live catalog (first key when it isn't).
  useEffect(() => {
    const firstKey = starbaseInfo?.itemCatalog?.[0]?.key;
    if (firstKey) setVaultItemKey((prev) => (starbaseInfo.itemCatalog.some((c: any) => c.key === prev) ? prev : firstKey));
  }, [starbaseInfo]);

  const structureMaxLevel = planet.structureMaxLevel ?? 5;
  // Max level + starbase cost come off the wire on pg (v2.0.7 #3).
  const starbaseCost = planet.starbaseCost ?? 1_500_000;
  const starbaseBuilt = planet.starbase?.built === true;
  const vaultCredits = isPg() ? (starbaseInfo?.vault?.credits ?? 0) : (planet.starbase?.vault?.credits || 0);
  const vaultItems = isPg() ? (starbaseInfo?.vault?.items ?? {}) : (planet.starbase?.vault?.items || {});
  const vaultInSector = isPg() ? starbaseInfo?.inSector === true : true;
  const STARBASE_ITEMS: { key: string; label: string }[] = isPg()
    ? ((starbaseInfo?.itemCatalog ?? []) as Array<{ key: string; name: string }>).map((c) => ({ key: c.key, label: c.name }))
    : [
        { key: 'workers', label: 'Workers' },
        { key: 'fighters', label: 'Fighters' },
        { key: 'beacons', label: 'Beacons' },
        { key: 'mines', label: 'Mines' },
        { key: 'shipCloakingDevices', label: 'Ship Cloaks' },
        { key: 'goodsCloakingDevices', label: 'Goods Cloaks' },
      ];

  const vaultCredit = async (action: 'depositCredits' | 'withdrawCredits') => {
    const amount = parseInt(vaultCreditAmount);
    if (isNaN(amount) || amount <= 0) { toast.error('Error', 'Enter a valid amount'); return; }
    setVaultBusy(true);
    try {
      const resp = await planetStarbaseVault({ planetId, action, amount });
      if (resp.ok) {
        toast.success(action === 'depositCredits' ? 'Deposited' : 'Withdrawn', `${amount.toLocaleString()} credits ${action === 'depositCredits' ? 'stored' : 'retrieved'}.`);
        setVaultCreditAmount('');
        await reloadPlanet();
        await refreshProfile();
      } else {
        toast.error('Failed', resp.message || (action === 'depositCredits' ? 'Deposit failed' : 'Withdraw failed'));
      }
    } catch (e: any) { toast.error('Error', e.message || (action === 'depositCredits' ? 'Deposit failed' : 'Withdraw failed')); }
    finally { setVaultBusy(false); }
  };

  const vaultItem = async (action: 'depositItem' | 'withdrawItem') => {
    const amount = parseInt(vaultItemAmount);
    if (isNaN(amount) || amount <= 0) { toast.error('Error', 'Enter a valid quantity'); return; }
    setVaultItemBusy(true);
    try {
      const resp = await planetStarbaseVault({ planetId, action, amount, itemKey: vaultItemKey });
      if (resp.ok) {
        toast.success(action === 'depositItem' ? 'Stored' : 'Retrieved', `${amount} ${vaultItemKey} ${action === 'depositItem' ? 'stored' : 'retrieved'}.`);
        setVaultItemAmount('');
        await reloadPlanet();
      } else {
        toast.error('Failed', resp.message || (action === 'depositItem' ? 'Deposit failed' : 'Withdraw failed'));
      }
    } catch (e: any) { toast.error('Error', e.message || (action === 'depositItem' ? 'Deposit failed' : 'Withdraw failed')); }
    finally { setVaultItemBusy(false); }
  };

  const buildStarbase = async () => {
    setBuildingStarbase(true);
    try {
      const resp = await planetBuildStarbase({ planetId });
      if (resp.ok) { toast.success('Starbase Built', 'Your planet now has a Starbase.'); await reloadPlanet(); }
      else { toast.error('Failed', resp.message || 'Could not build Starbase'); }
    } catch (e: any) { toast.error('Error', e.message || 'Build failed'); }
    finally { setBuildingStarbase(false); }
  };

  return (
    <Panel
      title="Starbase"
      emoji="🛰️"
      accent="legend"
      value={starbaseBuilt ? `${vaultCredits.toLocaleString()} cr` : allStructuresMaxed(planet) ? 'Ready to build' : 'Locked'}
      collapsible
      storageKey="planet.starbase"
      defaultCollapsed
    >
      {starbaseBuilt ? (
        <>
          <Note tone="body">Starbase online — store credits and items here, and swap ships at this planet.</Note>
          <PanelSection title="Credit vault" />
          <KV label="Vault" value={`${vaultCredits.toLocaleString()} credits`} />
          {vaultInSector && (
            <FieldRow>
              <Field flex placeholder="Credits" keyboardType="numeric" value={vaultCreditAmount} onChangeText={setVaultCreditAmount} />
              <Button block={false} style={{ marginTop: 0 }} label="Deposit" onPress={() => void vaultCredit('depositCredits')} disabled={vaultBusy} />
              <Button block={false} style={{ marginTop: 0 }} tone="ghost" label="Withdraw" onPress={() => void vaultCredit('withdrawCredits')} disabled={vaultBusy} />
            </FieldRow>
          )}
          {/* Item vault (#898 follow-up) */}
          <PanelSection title="Item vault" />
          <Chips options={STARBASE_ITEMS.map((it) => ({ id: it.key, label: `${it.label} (${(vaultItems as any)[it.key] || 0})` }))} value={vaultItemKey} onChange={setVaultItemKey} />
          {vaultInSector && (
            <FieldRow>
              <Field flex placeholder="Qty" keyboardType="numeric" value={vaultItemAmount} onChangeText={setVaultItemAmount} />
              <Button block={false} style={{ marginTop: 0 }} label="Store" onPress={() => void vaultItem('depositItem')} disabled={vaultItemBusy} />
              <Button block={false} style={{ marginTop: 0 }} tone="ghost" label="Take" onPress={() => void vaultItem('withdrawItem')} disabled={vaultItemBusy} />
            </FieldRow>
          )}
          <Note>{vaultInSector ? "Vault credit/item operations require being in this planet's sector." : 'Fly to this sector to deposit or withdraw from the vault.'}</Note>
          {/* Hangar — swap your active ship at this Starbase (#900, gap #34).
              Selling is Starport-only, so the Sell action is hidden here.
              In-sector only: `ship.switch` is a storage-POINT op, so the
              panel hides out of sector rather than offering a dead swap. */}
          {vaultInSector && (
            <>
              <PanelSection title="🛸 Hangar" />
              <HangarPanel allowSell={false} offerCargoMove />
            </>
          )}
        </>
      ) : allStructuresMaxed(planet) ? (
        <>
          <Note tone="body">All structures maxed — build a Starbase to store ships, credits, and items at this planet.</Note>
          <Button label={buildingStarbase ? 'Building…' : `Build Starbase (${starbaseCost.toLocaleString()} cr)`} onPress={() => void buildStarbase()} disabled={buildingStarbase} />
          <Note>Limit: one Starbase per player — grow your corporation to command more.</Note>
        </>
      ) : (
        <Note>
          Bring every structure (warehouse, habitat, factory, shield, barracks, citadel) to Level {structureMaxLevel} to unlock the Starbase ({starbaseCost.toLocaleString()} cr).
        </Note>
      )}
    </Panel>
  );
};
