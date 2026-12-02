import React, { useEffect, useState } from 'react';
import { planetDeposit, planetWithdraw } from '../../../services/actions';
import { CARGO_COMMODITIES } from '../../constants/resourceTypes';
import { useToast } from '../../contexts/ToastContext';
import { maxWithdrawable, type CargoVolumes } from '../../utils/planetCargo';
import { BottomSheet, Button, Chips, Field, FieldRow, KV, Note, SegmentedTabs } from '../ui';
import { titleCase, type Commodity, type PlanetData } from './types';

export type TransferDirection = 'deposit' | 'withdraw';

/**
 * Transfer sheet (3.0 E4) — the Deposit and Withdraw modals folded into ONE
 * BottomSheet with a direction toggle (the Banking pattern). Same calls
 * (planetDeposit / planetWithdraw), same validation, same Max ceiling for
 * withdrawals (min(stored, free EFFECTIVE holds / volume) — the server's own
 * check). A direction the corp storage policy blocks is disabled, not hidden.
 */
export const PlanetTransferSheet: React.FC<{
  visible: boolean;
  onClose: () => void;
  planetId: string;
  planet: PlanetData;
  shipCargo: { fuel: number; organics: number; equipment: number };
  shipCargoUsed: number;
  shipCargoCapacity: number;
  shipCargoVolumes: CargoVolumes | null;
  /** Direction to open on; falls back to the first allowed one. */
  initialDirection?: TransferDirection;
  onDone: () => Promise<void>;
}> = ({ visible, onClose, planetId, planet, shipCargo, shipCargoUsed, shipCargoCapacity, shipCargoVolumes, initialDirection, onDone }) => {
  const { toast } = useToast();
  const canDeposit = planet.storageDeposit ?? true;
  const canWithdraw = planet.storageWithdraw ?? true;
  const [direction, setDirection] = useState<TransferDirection>('deposit');
  const [commodity, setCommodity] = useState<Commodity>('fuel');
  const [quantity, setQuantity] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const wanted = initialDirection ?? 'deposit';
    setDirection(wanted === 'deposit' ? (canDeposit ? 'deposit' : 'withdraw') : canWithdraw ? 'withdraw' : 'deposit');
  }, [visible, initialDirection, canDeposit, canWithdraw]);

  const close = () => {
    setQuantity('');
    onClose();
  };

  const submit = async () => {
    const qty = parseInt(quantity);
    if (isNaN(qty) || qty <= 0) {
      toast.error('Error', 'Please enter a valid quantity');
      return;
    }
    try {
      setBusy(true);
      const response = direction === 'deposit'
        ? await planetDeposit({ planetId, commodity, quantity: qty })
        : await planetWithdraw({ planetId, commodity, quantity: qty });
      if (response.ok) {
        toast.success('Success', `${direction === 'deposit' ? 'Deposited' : 'Withdrew'} ${qty} ${commodity}`);
        setQuantity('');
        onClose();
        await onDone();
      } else {
        toast.error('Error', response.message || `Failed to ${direction} cargo`);
      }
    } catch (error) {
      console.error(`Error ${direction}ing:`, error);
      toast.error('Error', `Failed to ${direction} cargo`);
    } finally {
      setBusy(false);
    }
  };

  const depositing = direction === 'deposit';
  const available = depositing ? shipCargo[commodity] : planet.storage[commodity];
  const full = shipCargoUsed >= shipCargoCapacity;

  return (
    <BottomSheet
      visible={visible}
      onClose={close}
      title="Transfer cargo"
      emoji="🔁"
      subtitle={planet.name}
      maxHeightFraction={0.8}
      footer={<Button label={depositing ? 'Deposit' : 'Withdraw'} onPress={() => void submit()} busy={busy} disabled={busy} />}
    >
      <SegmentedTabs
        variant="chips"
        tabs={[
          { id: 'deposit', label: 'Deposit to planet', disabled: !canDeposit },
          { id: 'withdraw', label: 'Withdraw to ship', disabled: !canWithdraw },
        ]}
        active={direction}
        onChange={setDirection}
      />
      <Chips options={CARGO_COMMODITIES.map((c) => ({ id: c, label: titleCase(c) }))} value={commodity} onChange={setCommodity} />
      <KV label={depositing ? 'Aboard' : 'Stored'} value={`${available} ${commodity}`} style={{ marginTop: 8 }} />
      <KV label="Ship cargo" value={`${shipCargoUsed}/${shipCargoCapacity} holds used${full ? ' (FULL)' : ''}`} />
      <FieldRow>
        <Field flex placeholder="Enter quantity" value={quantity} onChangeText={setQuantity} keyboardType="numeric" />
        {!depositing && (
          <Button
            block={false}
            tone="ghost"
            label="Max"
            style={{ marginTop: 0 }}
            onPress={() =>
              setQuantity(
                String(
                  maxWithdrawable({
                    commodity,
                    stored: planet.storage[commodity] ?? 0,
                    capacity: shipCargoCapacity,
                    used: shipCargoUsed,
                    volumes: shipCargoVolumes,
                  }),
                ),
              )
            }
          />
        )}
      </FieldRow>
      {!canDeposit || !canWithdraw ? <Note>🔒 Corp policy blocks member {!canDeposit && !canWithdraw ? 'deposits and withdrawals' : !canDeposit ? 'deposits' : 'withdrawals'} here.</Note> : null}
    </BottomSheet>
  );
};
