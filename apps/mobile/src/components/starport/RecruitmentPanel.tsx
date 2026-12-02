import React, { useState } from 'react';
import { starportPurchasePersonnel } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { buildPricingBreakdown, type ReputationPricingInfo } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Field, FieldRow, Note, Panel, Row } from '../ui';

/**
 * Recruitment (3.0 E4, registry key `starport.recruitment`) — ONE Panel:
 * Security Personnel + Mining Workers rows (price as the value), each with
 * a quantity field and Hire (starportPurchasePersonnel). pg prices ride the
 * items catalog (security_fighters 100 / mining_workers 300); legacy keeps
 * its 500/300. Server-side charge is always catalog truth.
 */
export const RecruitmentPanel: React.FC<{
  reputationPricing: ReputationPricingInfo | null;
  surfaceFailure: (title: string, response: any, fallback: string) => void;
}> = ({ reputationPricing, surfaceFailure }) => {
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [fighterQuantity, setFighterQuantity] = useState('1');
  const [workerQuantity, setWorkerQuantity] = useState('1');
  const [processing, setProcessing] = useState(false);
  const FIGHTER_PRICE = isPg() ? 100 : 500;
  const WORKER_PRICE = 300;
  const fighterQty = parseInt(fighterQuantity) || 0;
  const workerQty = parseInt(workerQuantity) || 0;

  const handlePurchasePersonnel = (personnelType: 'fighters' | 'workers', quantity: string, displayName: string, costPerUnit: number) => {
    const qty = parseInt(quantity);
    if (!qty || qty <= 0) { toast.error('Invalid Quantity', 'Please enter a positive number.'); return; }
    const totalCost = qty * costPerUnit;
    const playerCredits = profile?.credits || 0;
    if (playerCredits < totalCost) {
      toast.error('Insufficient Credits', `Need ${totalCost.toLocaleString()} credits, have ${playerCredits.toLocaleString()} credits.`);
      return;
    }
    confirm({
      title: 'Hire Personnel',
      message: `Hire ${qty} ${displayName} for ${totalCost.toLocaleString()} credits?\n\n${costPerUnit.toLocaleString()} credits per unit`,
      confirmText: 'Hire',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setProcessing(true);
        try {
          const response = await starportPurchasePersonnel({ personnelType, quantity: qty });
          if (response.ok) {
            await refreshProfile();
            toast.success('Personnel Hired!', `Hired ${qty} ${displayName}. Cost: ${totalCost.toLocaleString()} credits. Personnel added to inventory.`);
            if (personnelType === 'fighters') setFighterQuantity('1');
            else setWorkerQuantity('1');
          } else {
            surfaceFailure('Purchase Failed', response, 'Unable to hire personnel.');
          }
        } catch (err) {
          console.error('Personnel purchase error:', err);
          toast.error('Purchase Failed', 'Unable to hire personnel. Please try again.');
        } finally {
          setProcessing(false);
        }
      },
    });
  };

  return (
    <Panel title="Hire Personnel" emoji="👥" subtitle="Trained staff for planetary operations • Added to inventory" panelKey="starport.recruitment">
      <Row emoji="⚔️" title="Security Personnel (Fighters)" detail="Trained fighters for planetary defense systems" value={`${FIGHTER_PRICE} cr/unit`} />
      <FieldRow>
        <Field flex value={fighterQuantity} onChangeText={setFighterQuantity} placeholder="1" keyboardType="numeric" editable={!processing} />
        <Button block={false} style={{ marginTop: 0 }} label={processing ? 'Processing...' : 'Hire Fighters'} onPress={() => handlePurchasePersonnel('fighters', fighterQuantity, 'Fighters', FIGHTER_PRICE)} disabled={processing} />
      </FieldRow>
      <Note>Total: {(fighterQty * FIGHTER_PRICE).toLocaleString()} credits</Note>

      <Row emoji="⛏️" title="Mining Workers" detail="Skilled workers for planetary resource extraction" value={`${WORKER_PRICE} cr/unit`} style={{ marginTop: 8 }} />
      <FieldRow>
        <Field flex value={workerQuantity} onChangeText={setWorkerQuantity} placeholder="1" keyboardType="numeric" editable={!processing} />
        <Button block={false} style={{ marginTop: 0 }} label={processing ? 'Processing...' : 'Hire Workers'} onPress={() => handlePurchasePersonnel('workers', workerQuantity, 'Workers', WORKER_PRICE)} disabled={processing} />
      </FieldRow>
      <Note>Total: {(workerQty * WORKER_PRICE).toLocaleString()} credits</Note>
    </Panel>
  );
};
