import React, { createContext, useContext, useState } from 'react';

interface CombatContextType {
  isCombatMode: boolean;
  setIsCombatMode: (value: boolean) => void;
  combatPlayers: any[];
  setCombatPlayers: (players: any[]) => void;
}

const CombatContext = createContext<CombatContextType | undefined>(undefined);

export const CombatProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isCombatMode, setIsCombatMode] = useState(false);
  const [combatPlayers, setCombatPlayers] = useState<any[]>([]);

  return (
    <CombatContext.Provider value={{ 
      isCombatMode, 
      setIsCombatMode,
      combatPlayers,
      setCombatPlayers
    }}>
      {children}
    </CombatContext.Provider>
  );
};

export const useCombat = (): CombatContextType => {
  const context = useContext(CombatContext);
  if (!context) {
    throw new Error('useCombat must be used within a CombatProvider');
  }
  return context;
};