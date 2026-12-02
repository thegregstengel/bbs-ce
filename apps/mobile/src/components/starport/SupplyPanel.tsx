import React, { useState } from 'react';
import { View } from 'react-native';
import { starportPurchaseEquipment } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { buildPricingBreakdown, type ReputationPricingInfo } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, ErrorState, Field, FieldRow, LoadingState, Note, Panel, Row } from '../ui';
import { SUPPLY_DESCRIPTIONS, SUPPLY_ICONS, type SupplyItem } from './types';

/**
 * Supply (3.0 E4, registry key `starport.supply`) — ONE Panel, one row per
 * live items-catalog item (THE price authority), price as the value, a
 * quantity field + Purchase (starportPurchaseEquipment). Until v2.0.13 this
 * was three hand-written cards, so the four ordnance kinds the catalog
 * prices could never be bought here — and therefore never deployed.
 */
export const SupplyPanel: React.FC<{
  supplyPrices: SupplyItem[] | null;
  supplyPricesError: string | null;
  reload: () => void;
  reputationPricing: ReputationPricingInfo | null;
  surfaceFailure: (title: string, response: any, fallback: string) => void;
}> = ({ supplyPrices, supplyPricesError, reload, reputationPricing, surfaceFailure }) => {
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  // Quantities are keyed by catalog item key.
  const [supplyQuantities, setSupplyQuantities] = useState<Record<string, string>>({});
  const [processing, setProcessing] = useState(false);

  /** `itemKey` is the live items-catalog key (nav_beacon, turret, …). */
  const handlePurchaseEquipment = (itemKey: string, quantity: string, displayName: string, costPerUnit: number) => {
    const qty = parseInt(quantity);
    if (!qty || qty <= 0) { toast.error('Invalid Quantity', 'Please enter a positive number.'); return; }
    const totalCost = qty * costPerUnit;
    const playerCredits = profile?.credits || 0;
    if (playerCredits < totalCost) {
      toast.error('Insufficient Credits', `Need ${totalCost.toLocaleString()} credits, have ${playerCredits.toLocaleString()} credits.`);
      return;
    }
    confirm({
      title: 'Purchase Equipment',
      message: `Purchase ${qty} ${displayName} for ${totalCost.toLocaleString()} credits?\n\n${costPerUnit.toLocaleString()} credits per unit\n\nEquipment will be added to inventory for deployment.`,
      confirmText: 'Purchase',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setProcessing(true);
        try {
          const response = await starportPurchaseEquipment({ equipmentType: itemKey, quantity: qty });
          if (response.ok) {
            await refreshProfile();
            toast.success('Equipment Purchased!', `Purchased ${qty} ${displayName}. Cost: ${totalCost.toLocaleString()} credits. Equipment added to inventory.`);
            setSupplyQuantities((q) => ({ ...q, [itemKey]: '1' }));
          } else {
            surfaceFailure('Purchase Failed', response, 'Unable to purchase equipment.');
          }
        } catch (err) {
          console.error('Equipment purchase error:', err);
          toast.error('Purchase Failed', 'Unable to purchase equipment. Please try again.');
        } finally {
          setProcessing(false);
        }
      },
    });
  };

  // v2.0.7: a failed price fetch used to leave the Supply shop spinning forever.
  if (!supplyPrices) {
    return supplyPricesError ? <ErrorState message={supplyPricesError} onRetry={reload} /> : <LoadingState panels={1} />;
  }

  return (
    <Panel title="Tactical Equipment" emoji="🧰" subtitle="Deployable systems and defensive technology • Added to inventory" value={`${supplyPrices.length}`} panelKey="starport.supply">
      {supplyPrices.map((item) => {
        const qtyText = supplyQuantities[item.key] ?? '1';
        const qty = parseInt(qtyText) || 0;
        const total = qty * item.price;
        return (
          <View key={item.key} style={{ marginBottom: 8 }}>
            <Row emoji={SUPPLY_ICONS[item.key] ?? '📦'} title={item.name} detail={SUPPLY_DESCRIPTIONS[item.key] ?? 'Carried in your hold until you deploy it from the Ship screen.'} value={`${item.price.toLocaleString()} cr`} />
            <FieldRow>
              <Field flex value={qtyText} onChangeText={(t) => setSupplyQuantities((q) => ({ ...q, [item.key]: t.replace(/[^0-9]/g, '') }))} placeholder="1" keyboardType="numeric" editable={!processing} />
              <Button block={false} style={{ marginTop: 0 }} label={processing ? 'Processing...' : 'Purchase'} onPress={() => handlePurchaseEquipment(item.key, qtyText, item.name, item.price)} disabled={processing} />
            </FieldRow>
            {/* No "Max N per purchase" — the per-transaction cap is gone; deployables
                are still bounded where it counts: sectorCap/playerCap at deploy time. */}
            <Note>Total: {total.toLocaleString()} credits</Note>
          </View>
        );
      })}
    </Panel>
  );
};
