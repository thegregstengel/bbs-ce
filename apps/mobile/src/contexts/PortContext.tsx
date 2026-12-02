import React, { createContext, useContext, useState, useCallback } from 'react';
import { portGetServices } from '../../services/actions';

export type PortServiceMode = 'menu' | 'trading' | 'banking' | 'repair' | 'supplies' | 'blackmarket' | 'tavern' | 'upgrades' | 'defenseStation' | 'informants';

export interface PortService {
  service: string;
  available: boolean;
  name: string;
  description: string;
  icon: string;
}

export interface PortInfo {
  id: string;
  name: string;
  archetype: string;
  tier: string;
  description?: string;
}

/** pg-only service pricing (v2.0.6) — the season config's real numbers; null on legacy. */
export interface PortServicePricing {
  provisionRate: number;
  provisionMaxPerCycle: number;
  provisionsBoughtThisCycle: number;
  /** #369: base (first-turn) price; absent on servers before the escalation. */
  provisionBaseRate?: number;
  /** #369: price multiplier per turn bought within one cycle. */
  provisionPriceGrowth?: number;
  /** #369: price of each remaining turn in this cycle's ration, in order. */
  provisionPrices?: number[];
  intelCost: number;
  intelSectorsRevealed: number;
}

export interface ReputationPricingInfo {
  label: string;
  percentage: number;
  factionLabel?: string;
  factionPercentage?: number;
  traderLabel?: string;
  traderPercentage?: number;
}

export interface PortContextType {
  // Current port state
  currentPort: PortInfo | null;
  availableServices: PortService[];
  playersInSector: number;
  reputationPricing: ReputationPricingInfo | null;
  reputationMultiplier: number; // #1128: raw combined buy multiplier (1.0 = no modifier)
  servicePricing: PortServicePricing | null;

  // Navigation state
  currentMode: PortServiceMode;
  setCurrentMode: (mode: PortServiceMode) => void;
  
  // Port data loading
  loading: boolean;
  error: string | null;
  loadPortServices: (portId: string) => Promise<void>;
  refreshPortServices: () => Promise<void>;
  
  // Service availability checks
  isServiceAvailable: (service: string) => boolean;
  getServiceInfo: (service: string) => PortService | null;
}

const PortContext = createContext<PortContextType | undefined>(undefined);

export const PortProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentPort, setCurrentPort] = useState<PortInfo | null>(null);
  const [availableServices, setAvailableServices] = useState<PortService[]>([]);
  const [playersInSector, setPlayersInSector] = useState<number>(0);
  const [reputationPricing, setReputationPricing] = useState<ReputationPricingInfo | null>(null);
  const [reputationMultiplier, setReputationMultiplier] = useState<number>(1);
  const [servicePricing, setServicePricing] = useState<PortServicePricing | null>(null);
  const [currentMode, setCurrentMode] = useState<PortServiceMode>('menu');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadPortServices = useCallback(async (portId: string) => {
    try {
      setLoading(true);
      setError(null);
      
      console.log('Loading port services for port:', portId);
      const response = await portGetServices({ portId });
      
      if (response.ok) {
        setCurrentPort(response.data.port);
        setAvailableServices(response.data.services);
        setPlayersInSector(response.data.playersInSector);
        setReputationPricing(response.data.reputationPricing || null);
        setReputationMultiplier(typeof response.data.reputationMultiplier === 'number' ? response.data.reputationMultiplier : 1);
        setServicePricing(response.data.pricing || null);
        console.log('Port services loaded:', response.data);
      } else {
        console.error('Failed to load port services:', response);
        setError(response.message || 'Failed to load port information');
      }
    } catch (err) {
      console.error('Error loading port services:', err);
      setError('Unable to connect to port services');
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshPortServices = useCallback(async () => {
    if (currentPort?.id) {
      await loadPortServices(currentPort.id);
    }
  }, [currentPort?.id, loadPortServices]);

  const isServiceAvailable = useCallback((service: string): boolean => {
    return availableServices.some(s => s.service === service && s.available);
  }, [availableServices]);

  const getServiceInfo = useCallback((service: string): PortService | null => {
    return availableServices.find(s => s.service === service) || null;
  }, [availableServices]);

  const value: PortContextType = {
    currentPort,
    availableServices,
    playersInSector,
    reputationPricing,
    reputationMultiplier,
    servicePricing,
    currentMode,
    setCurrentMode,
    loading,
    error,
    loadPortServices,
    refreshPortServices,
    isServiceAvailable,
    getServiceInfo,
  };

  return (
    <PortContext.Provider value={value}>
      {children}
    </PortContext.Provider>
  );
};

export const usePort = (): PortContextType => {
  const context = useContext(PortContext);
  if (!context) {
    throw new Error('usePort must be used within a PortProvider');
  }
  return context;
};

/** Build pricing breakdown items from reputation pricing data for ConfirmDialog */
export function buildPricingBreakdown(
  repPricing: ReputationPricingInfo | null | undefined,
): { label: string; percentage: number }[] | undefined {
  if (!repPricing) return undefined;
  const items: { label: string; percentage: number }[] = [];
  if (repPricing.factionLabel && repPricing.factionPercentage !== undefined) {
    items.push({ label: repPricing.factionLabel, percentage: repPricing.factionPercentage });
  }
  if (repPricing.traderLabel && repPricing.traderPercentage !== undefined) {
    items.push({ label: repPricing.traderLabel, percentage: repPricing.traderPercentage });
  }
  return items.length > 0 ? items : undefined;
}