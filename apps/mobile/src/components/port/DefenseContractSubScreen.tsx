/**
 * Defense Contract (3.0 E2, #508) — extracted from NavScreen's inline
 * `defenseStation` branch. Purchase combat immunity: blocks players AND
 * pirate/patrol ambushes. The defense service belongs to the PORT itself
 * (federation / stardock / merchant exchange archetypes) — no station POI.
 */
import React, { useState } from 'react';
import { defenseStationPay } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { useToast } from '../../contexts/ToastContext';
import { Panel, Row, StatusBanner, SubScreen } from '../ui';

export interface DefenseContractSubScreenProps {
  portId: string;
  portName?: string;
  immunityUntil: Date | null;
  onBack: () => void;
  /** #412: contracts stack, so a captain must be able to give it up — anywhere, no refund. */
  onVoid: () => void;
  /** The server's new immunity window after a purchase (the screen keeps the one copy). */
  onPurchased: (immunityUntil: Date | null) => void;
}

const fmtTime = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const DefenseContractSubScreen: React.FC<DefenseContractSubScreenProps> = ({ portId, portName, immunityUntil, onBack, onVoid, onPurchased }) => {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const immunityActive = !!immunityUntil && immunityUntil > new Date();

  const purchase = async () => {
    if (!portId) {
      toast.error('Error', 'No defense station found in this sector.');
      return;
    }
    setLoading(true);
    try {
      const response = await defenseStationPay({ stationId: portId });
      if (response?.ok) {
        const rawImmunity = response.data?.immunityUntil;
        const immunityDate = rawImmunity ? new Date((rawImmunity._seconds ?? rawImmunity.seconds ?? 0) * 1000) : null;
        toast.success(
          'Contract Active',
          `${response.data?.message ?? 'Defense contract purchased.'} Immunity active until ${immunityDate ? fmtTime(immunityDate) : 'unknown'} — Cost: ${(response.data?.cost ?? 0).toLocaleString()} cr`
        );
        onPurchased(immunityDate);
      } else {
        toast.error('Contract Failed', response?.message || 'Unable to purchase defense contract.');
      }
    } catch (err: any) {
      toast.error('Contract Failed', err?.message || 'Purchase failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <SubScreen title="Defense Contract" emoji="🛡️" subtitle={portName} value={immunityActive ? 'Immune' : 'None'} onBack={onBack} backLabel="Port">
      {immunityActive ? (
        <StatusBanner
          accent="federation"
          emoji="🛡️"
          title={`Immune until ${fmtTime(immunityUntil!)}`}
          detail="No one can attack you — and you can't attack or lay mines. Void it to end immunity now. No refund."
          action={{ label: 'Void', onPress: onVoid }}
        />
      ) : (
        <StatusBanner accent="info" emoji="🛡️" title="No combat immunity" detail="Players and pirate/patrol ambushes can reach you." />
      )}

      <Panel
        title="Defense Contract"
        emoji="🛡️"
        value="4,000 cr"
        accent="federation"
        subtitle={isPg()
          ? 'Stacks with existing immunity. On-hand credits only — the bank stays untouched.'
          : 'Stacks with existing immunity. Prefer on-hand credits; bank withdrawal adds 10% fee.'}
      >
        <Row
          emoji="⏱️"
          title="2 hours of combat immunity"
          detail="Blocks players AND pirate/patrol ambushes."
          action={{ label: loading ? 'Purchasing…' : 'Purchase', onPress: () => void purchase(), disabled: loading || !portId }}
        />
      </Panel>
    </SubScreen>
  );
};
