import React, { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react';
import NetInfo, { NetInfoState } from '@react-native-community/netinfo';

interface NetworkContextType {
  isConnected: boolean;
  isReconnecting: boolean;
}

const NetworkContext = createContext<NetworkContextType>({
  isConnected: true,
  isReconnecting: false,
});

export const useNetwork = () => useContext(NetworkContext);

interface NetworkProviderProps {
  children: React.ReactNode;
  onReconnect?: () => void;
}

export const NetworkProvider: React.FC<NetworkProviderProps> = ({ children, onReconnect }) => {
  const [isConnected, setIsConnected] = useState(true);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const wasDisconnected = useRef(false);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state: NetInfoState) => {
      const connected = state.isConnected !== false && state.isInternetReachable !== false;

      if (!connected && !wasDisconnected.current) {
        // Just lost connection
        wasDisconnected.current = true;
        setIsConnected(false);
        setIsReconnecting(false);
      } else if (connected && wasDisconnected.current) {
        // Reconnected after being offline
        wasDisconnected.current = false;
        setIsReconnecting(true);
        setIsConnected(true);

        // Brief reconnecting state, then fire onReconnect callback
        setTimeout(() => {
          setIsReconnecting(false);
          onReconnect?.();
        }, 1000);
      } else if (connected) {
        setIsConnected(true);
      }
    });

    return () => unsubscribe();
  }, [onReconnect]);

  return (
    <NetworkContext.Provider value={{ isConnected, isReconnecting }}>
      {children}
    </NetworkContext.Provider>
  );
};
