import React, { createContext, useContext } from 'react';

interface NavigationContextType {
  navigateToTab: (tabId: string) => void;
}

const NavigationContext = createContext<NavigationContextType | undefined>(undefined);

export const NavigationProvider: React.FC<{
  children: React.ReactNode;
  navigateToTab: (tabId: string) => void;
}> = ({ children, navigateToTab }) => {
  return (
    <NavigationContext.Provider value={{ navigateToTab }}>
      {children}
    </NavigationContext.Provider>
  );
};

export const useNavigation = (): NavigationContextType => {
  const context = useContext(NavigationContext);
  if (!context) {
    throw new Error('useNavigation must be used within a NavigationProvider');
  }
  return context;
};