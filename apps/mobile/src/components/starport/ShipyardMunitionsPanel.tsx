import React, { useState } from 'react';
import { View } from 'react-native';
import { starportPurchaseWeapons } from '../../../services/actions';
import { COMBAT_STAT_CONFIG, PURCHASABLE_STATS, type CombatStat } from '../../constants/resourceTypes';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { buildPricingBreakdown } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Note, Panel, PanelSection, Row, Stepper } from '../ui';
import type { ShipyardCtx } from './types';

/**
 * Munitions (3.0 E4, registry key `shipyard.munitions`, open). Fighter and
 * torpedo restock (starportPurchaseWeapons) up to the bay caps; unit prices
 * off the wire on pg (v2.0.7), reputation-adjusted constants on legacy (#1039).
 */
export const ShipyardMunitionsPanel: React.FC<{ ctx: ShipyardCtx }> = ({ ctx }) => {
  const { shipInfo, busy, setBusy, surfaceFailure, reloadShipInfo, reputationPricing, restockUnitPrice } = ctx;
  const { updateCredits, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [weaponQty, setWeaponQty] = useState<Record<string, number>>({});

  const handleWeaponPurchase = (stat: CombatStat) => {
    const config = COMBAT_STAT_CONFIG[stat];
    const qty = weaponQty[stat] || 0;
    if (qty <= 0) return;
    const totalCost = qty * restockUnitPrice(stat);
    confirm({
      title: `Buy ${config.label}`,
      message: `Purchase ${qty} ${config.label.toLowerCase()} for ${totalCost.toLocaleString()} credits?`,
      confirmText: 'Buy',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        try {
          setBusy(true);
          updateCredits(-totalCost);
          const response = await starportPurchaseWeapons({ stat, quantity: qty });
          if (response.ok) {
            await refreshProfile();
            await reloadShipInfo();
            setWeaponQty((prev) => ({ ...prev, [stat]: 0 }));
            toast.success('Purchase Complete', `Loaded ${response.data?.quantity || qty} ${config.label.toLowerCase()} onto your ship.`);
          } else {
            updateCredits(totalCost);
            surfaceFailure('Purchase Failed', response, 'Unable to complete purchase');
          }
        } catch (err) {
          updateCredits(totalCost);
          console.error('Weapon purchase error:', err);
          toast.error('Purchase Failed', 'Unable to complete purchase');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const summary = PURCHASABLE_STATS.map((stat) => `${stat === 'fighters' ? '🛩️' : '🚀'} ${shipInfo?.stats?.[stat] || 0}`).join(' · ');

  return (
    <Panel title="Munitions" emoji="🚁" value={summary} collapsible storageKey="shipyard.munitions">
      {PURCHASABLE_STATS.map((stat) => {
        const config = COMBAT_STAT_CONFIG[stat as CombatStat];
        const current = stat === 'torps' ? shipInfo?.stats?.torps || 0 : shipInfo?.stats?.[stat] || 0;
        const maxCapacity = (shipInfo?.baseStats?.[stat] || 0) + (shipInfo?.upgrades?.[stat] || 0);
        const room = Math.max(0, maxCapacity - current);
        const qty = weaponQty[stat] || 0;
        const unitPrice = restockUnitPrice(stat as CombatStat);
        const totalCost = qty * unitPrice;
        const atMax = room <= 0;
        return (
          <View key={stat}>
            <PanelSection title={`${stat === 'fighters' ? '🚁' : '🚀'} ${config.label} bay`} />
            <Row title={config.label} detail={`${unitPrice.toLocaleString()} cr each`} value={`${current} / ${maxCapacity}`} />
            {atMax ? (
              <Note tone="ok">Fully loaded</Note>
            ) : (
              <>
                <Stepper
                  value={qty}
                  min={0}
                  max={room}
                  onChange={(n) => setWeaponQty((prev) => ({ ...prev, [stat]: n }))}
                  onText={(t) => {
                    const n = parseInt(t, 10);
                    setWeaponQty((prev) => ({ ...prev, [stat]: isNaN(n) ? 0 : Math.min(n, room) }));
                  }}
                  caption={totalCost > 0 ? `Total: ${totalCost.toLocaleString()} cr` : `room for ${room}`}
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Button block={false} tone="ghost" label="Max" onPress={() => setWeaponQty((prev) => ({ ...prev, [stat]: room }))} />
                  <Button style={{ flex: 1 }} label={busy ? 'Processing...' : `Buy ${config.label}`} onPress={() => handleWeaponPurchase(stat as CombatStat)} disabled={qty <= 0 || busy} />
                </View>
              </>
            )}
          </View>
        );
      })}
    </Panel>
  );
};
