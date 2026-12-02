import React, { createContext, useContext, useEffect, useState, useRef } from 'react';

interface NetworkContextType {
  isConnected: boolean;
  isReconnecting: boolean;
}

const NetworkContext = createContext<NetworkContextType>({
  isConnected: true,
  isReconnecting: false,
});

export const useNetwork = () => useContext(NetworkContext);

export const NetworkProvider: React.FC<{ children: React.ReactNode; onReconnect?: () => void }> = ({ children, onReconnect }) => {
  const [isConnected, setIsConnected] = useState(navigator.onLine);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const wasDisconnected = useRef(false);

  useEffect(() => {
    const handleOffline = () => {
      wasDisconnected.current = true;
      setIsConnected(false);
      setIsReconnecting(false);
    };

    const handleOnline = () => {
      if (wasDisconnected.current) {
        wasDisconnected.current = false;
        setIsReconnecting(true);
        setIsConnected(true);
        setTimeout(() => {
          setIsReconnecting(false);
          onReconnect?.();
        }, 1000);
      } else {
        setIsConnected(true);
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [onReconnect]);

  return (
    <NetworkContext.Provider value={{ isConnected, isReconnecting }}>
      {children}
    </NetworkContext.Provider>
  );
};
