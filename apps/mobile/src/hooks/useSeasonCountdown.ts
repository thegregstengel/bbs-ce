import { useState, useEffect } from 'react';
import { calculateSeasonCountdown, SeasonCountdown } from '../utils/seasonCountdown';

/**
 * Hook for real-time season countdown
 * Provides live countdown updates for season end times
 */
export function useSeasonCountdown(endDate?: string | Date): SeasonCountdown | null {
  const [countdown, setCountdown] = useState<SeasonCountdown | null>(null);
  
  useEffect(() => {
    if (!endDate) {
      setCountdown(null);
      return;
    }
    
    const updateCountdown = () => {
      const result = calculateSeasonCountdown(endDate);
      setCountdown(result);
    };
    
    updateCountdown(); // Initial update
    const interval = setInterval(updateCountdown, 1000);
    
    return () => clearInterval(interval);
  }, [endDate]);
  
  return countdown;
}