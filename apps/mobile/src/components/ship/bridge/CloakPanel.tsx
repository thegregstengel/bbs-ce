import React, { useCallback, useEffect, useState } from 'react';
import { shipActivateCloak, shipCloakDevices } from '../../../../services/actions';
import { useToast } from '../../../contexts/ToastContext';
import { Panel } from '../../ui';
import { ActionButton, Hint } from '../controls';

/**
 * Ship Cloak — registry key `bridge.cloak` (3.0 E3, #509; issue #815).
 * #381 cloak tiers: one Activate button per device tier aboard (2h / 8h /
 * 24h — the server catalog + inventory). Any action breaks the cloak;
 * StarNav 4+ sees through every tier.
 */
export interface CloakPanelProps {
  cloakedUntil: string | null | undefined;
  /** Legacy inventory count (older servers without the device catalog). */
  legacyDeviceCount: number;
  isConnected: boolean;
  onChanged: () => Promise<void> | void;
}

interface CloakDevice {
  key: string;
  name: string;
  hours: number;
  owned: number;
}

export const CloakPanel: React.FC<CloakPanelProps> = ({ cloakedUntil, legacyDeviceCount, isConnected, onChanged }) => {
  const { toast, confirm } = useToast();
  const [devices, setDevices] = useState<CloakDevice[] | null>(null);

  const loadDevices = useCallback(async () => {
    const r = await shipCloakDevices();
    if (r.ok) setDevices(r.data.devices);
  }, []);
  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  const handleActivate = (device?: CloakDevice) => {
    const span = device ? `${device.hours} hour${device.hours === 1 ? '' : 's'}` : 'its full window';
    confirm({
      title: '👻 Activate Ship Cloak',
      message: `Consume 1 ${device?.name ?? 'Ship Cloaking Device'} to hide your ship from sector scans for ${span}? Any action — moving, trading, attacking, or deploying — breaks the cloak instantly. Ships with StarNav 4+ can still detect you, whatever the tier.`,
      confirmText: 'Activate',
      onConfirm: async () => {
        try {
          const res = await shipActivateCloak(device?.key);
          if (res.ok) {
            const untilText = res.data?.cloakedUntil
              ? ` until ${new Date(res.data.cloakedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
              : '';
            toast.success('Cloak Engaged', `Your ship is hidden from sector scans${untilText}.`);
            void loadDevices();
            // Reload so the panel flips to "Cloak active until …" immediately
            // (v2.0.7 — cloakedUntil rides player.me/screens.ship; the header
            // context refreshes itself via the mutation-dirty listener).
            await onChanged();
          } else {
            const msg = res.data?.message || res.message || 'Failed to activate cloak';
            toast.error('Error', msg);
          }
        } catch (err) {
          toast.error('Error', 'Failed to activate cloak');
        }
      },
    });
  };

  const owned = devices ? devices.reduce((n, d) => n + d.owned, 0) : legacyDeviceCount;
  const cloakActive = !!cloakedUntil && new Date(cloakedUntil).getTime() > Date.now();
  const ownedTiers = (devices ?? []).filter((d) => d.owned > 0);

  return (
    <Panel title="Ship Cloak" emoji="👻" value={cloakActive ? '🫥 active' : `${owned} aboard`} accent={cloakActive ? 'legend' : 'info'} collapsible storageKey="bridge.cloak">
      <Hint>Hide your ship from sector scans for 2, 8 or 24 hours — the device decides. Any action breaks the cloak. StarNav 4+ sees through every tier.</Hint>
      {cloakActive ? (
        <Hint tone="info">
          🫥 Cloak active until {new Date(cloakedUntil as string).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} — any action breaks it
        </Hint>
      ) : ownedTiers.length > 0 ? (
        ownedTiers.map((d) => <ActionButton key={d.key} label={`Activate ${d.hours}h Cloak (${d.owned})`} onPress={() => handleActivate(d)} disabled={!isConnected} />)
      ) : devices === null && legacyDeviceCount > 0 ? (
        <ActionButton label="Activate Cloak" onPress={() => handleActivate()} disabled={!isConnected} />
      ) : (
        <Hint>Buy at a Black Market port</Hint>
      )}
    </Panel>
  );
};
