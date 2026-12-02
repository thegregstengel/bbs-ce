// registry key: nav.dock.store (3.0 E2, #508) — the port store switch.
import React from 'react';
import type { PortInfo, PortServiceMode } from '../../contexts/PortContext';
import { BankingSubScreen } from '../port/BankingSubScreen';
import { BlackMarketSubScreen } from '../port/BlackMarketSubScreen';
import { DefenseContractSubScreen } from '../port/DefenseContractSubScreen';
import { InformantsSubScreen } from '../port/InformantsSubScreen';
import { SuppliesSubScreen } from '../port/SuppliesSubScreen';
import { TavernSubScreen } from '../port/TavernSubScreen';
import { TechHubSubScreen } from '../port/TechHubSubScreen';
import { TradingSubScreen } from '../port/TradingSubScreen';

export interface PortSubScreenSwitchProps {
  mode: PortServiceMode;
  currentPort: PortInfo | null;
  onBack: () => void;
  installedUpgrades?: Record<string, boolean>;
  onUpgradeInstalled: (upgradeId: string) => void;
  defenseImmunityUntil: Date | null;
  onVoidImmunity: () => void;
  onDefensePurchased: (immunityUntil: Date | null) => void;
}

/**
 * The port service stores. Shared by the Dock tab and by the merged
 * Starport directory — a starport lists the SAME catalog service cards, so
 * tapping "Trading Floor" at the stardock opens this one implementation
 * rather than a second copy grown on the starport screen. Returns null in
 * `menu` mode so the caller falls through to its own directory.
 */
export const PortSubScreenSwitch: React.FC<PortSubScreenSwitchProps> = ({
  mode,
  currentPort,
  onBack,
  installedUpgrades,
  onUpgradeInstalled,
  defenseImmunityUntil,
  onVoidImmunity,
  onDefensePurchased,
}) => {
  switch (mode) {
    case 'trading': return <TradingSubScreen onBack={onBack} />;
    case 'banking': return <BankingSubScreen onBack={onBack} />;
    case 'supplies': return <SuppliesSubScreen onBack={onBack} />;
    case 'blackmarket': return <BlackMarketSubScreen onBack={onBack} />;
    case 'tavern': return <TavernSubScreen onBack={onBack} />;
    case 'informants': return <InformantsSubScreen onBack={onBack} />;
    case 'upgrades':
      return <TechHubSubScreen onBack={onBack} installedUpgrades={installedUpgrades} onUpgradeInstalled={onUpgradeInstalled} />;
    case 'defenseStation':
      // The defense service belongs to the PORT itself (federation / stardock /
      // merchant exchange archetypes) — no station POI needed. The old
      // `pois.stations` fallback searched a list that is always empty.
      return (
        <DefenseContractSubScreen
          portId={currentPort?.id ?? ''}
          portName={currentPort?.name}
          immunityUntil={defenseImmunityUntil}
          onBack={onBack}
          onVoid={onVoidImmunity}
          onPurchased={onDefensePurchased}
        />
      );
    default:
      return null;
  }
};
