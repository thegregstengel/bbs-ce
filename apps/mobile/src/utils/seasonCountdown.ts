/**
 * Season Countdown Utilities
 * Provides consistent countdown calculations and formatting for season timers
 */

export interface SeasonCountdown {
  timeLeft: number;
  formatted: string;
  urgencyLevel: 'safe' | 'warning' | 'urgent' | 'critical';
  phase: 'active' | 'ending-soon' | 'ending-now' | 'ended';
  color: string;
}

/**
 * Calculate countdown for season ending
 */
export function calculateSeasonCountdown(endDate: string | Date): SeasonCountdown {
  const now = new Date().getTime();
  const endTime = new Date(endDate).getTime();
  const timeLeft = endTime - now;
  
  if (timeLeft <= 0) {
    return {
      timeLeft: 0,
      formatted: 'Ended',
      urgencyLevel: 'critical',
      phase: 'ended',
      color: '#f44336'
    };
  }
  
  const days = Math.floor(timeLeft / (1000 * 60 * 60 * 24));
  const hours = Math.floor((timeLeft % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
  const minutes = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));
  const seconds = Math.floor((timeLeft % (1000 * 60)) / 1000);
  
  let formatted = '';
  let urgencyLevel: 'safe' | 'warning' | 'urgent' | 'critical' = 'safe';
  let phase: 'active' | 'ending-soon' | 'ending-now' | 'ended' = 'active';
  let color = '#64ffda';
  
  if (days > 7) {
    formatted = `${days} days`;
    urgencyLevel = 'safe';
    phase = 'active';
    color = '#64ffda'; // Cyan - safe
  } else if (days > 1) {
    formatted = `${days}d ${hours}h`;
    urgencyLevel = 'warning';
    phase = 'active';
    color = '#ffd54f'; // Yellow - warning
  } else if (hours > 1) {
    formatted = `${hours}h ${minutes}m`;
    urgencyLevel = 'urgent';
    phase = 'ending-soon';
    color = '#ff9800'; // Orange - urgent
  } else {
    formatted = `${minutes}m ${seconds}s`;
    urgencyLevel = 'critical';
    phase = 'ending-now';
    color = '#f44336'; // Red - critical
  }
  
  return {
    timeLeft,
    formatted,
    urgencyLevel,
    phase,
    color
  };
}

/**
 * Get countdown color based on urgency level
 */
export function getCountdownColor(urgencyLevel: string): string {
  switch (urgencyLevel) {
    case 'safe': return '#64ffda';     // Cyan - safe
    case 'warning': return '#ffd54f';  // Yellow - warning
    case 'urgent': return '#ff9800';   // Orange - urgent
    case 'critical': return '#f44336'; // Red - critical
    default: return '#64ffda';
  }
}

/**
 * Get countdown message based on time remaining
 */
export function getCountdownMessage(countdown: SeasonCountdown): string {
  switch (countdown.phase) {
    case 'ended':
      return 'Season has ended. Final leaderboards are available.';
    case 'ending-now':
      return 'Season ending very soon! Final positions being locked.';
    case 'ending-soon':
      return 'Season ending within 24 hours. Prepare for final rankings!';
    case 'active':
      if (countdown.urgencyLevel === 'warning') {
        return 'Season entering final week. Time to make your move!';
      }
      return 'Season is active. Good luck!';
    default:
      return '';
  }
}

/**
 * Get urgency icon based on countdown phase
 */
export function getCountdownIcon(countdown: SeasonCountdown): string {
  switch (countdown.phase) {
    case 'ended': return '🏁';
    case 'ending-now': return '🚨';
    case 'ending-soon': return '⚠️';
    case 'active': 
      return countdown.urgencyLevel === 'warning' ? '⏰' : '🌌';
    default: return '🌌';
  }
}

/**
 * Format time duration for display
 */
export function formatDuration(milliseconds: number, precision: 'auto' | 'precise' = 'auto'): string {
  if (milliseconds <= 0) return 'Ended';
  
  const days = Math.floor(milliseconds / (1000 * 60 * 60 * 24));
  const hours = Math.floor((milliseconds % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
  const minutes = Math.floor((milliseconds % (1000 * 60 * 60)) / (1000 * 60));
  const seconds = Math.floor((milliseconds % (1000 * 60)) / 1000);
  
  if (precision === 'precise') {
    return `${days}d ${hours}h ${minutes}m ${seconds}s`;
  }
  
  // Auto precision based on time remaining
  if (days > 7) {
    return `${days} days`;
  } else if (days > 1) {
    return `${days}d ${hours}h`;
  } else if (hours > 1) {
    return `${hours}h ${minutes}m`;
  } else {
    return `${minutes}m ${seconds}s`;
  }
}

/**
 * Check if season is ending soon (within 24 hours)
 */
export function isSeasonEndingSoon(endDate: string | Date): boolean {
  const countdown = calculateSeasonCountdown(endDate);
  return countdown.phase === 'ending-soon' || countdown.phase === 'ending-now';
}

/**
 * Check if season has ended
 */
export function hasSeasonEnded(endDate: string | Date): boolean {
  const countdown = calculateSeasonCountdown(endDate);
  return countdown.phase === 'ended';
}

/**
 * Get next milestone time for season countdown
 */
export function getNextMilestone(endDate: string | Date): { milestone: string; timeLeft: number } | null {
  const countdown = calculateSeasonCountdown(endDate);
  
  if (countdown.phase === 'ended') {
    return null;
  }
  
  const now = new Date().getTime();
  const endTime = new Date(endDate).getTime();
  
  // Calculate milestone times
  const oneDayBefore = endTime - (24 * 60 * 60 * 1000);
  const oneHourBefore = endTime - (60 * 60 * 1000);
  
  if (now < oneDayBefore) {
    return {
      milestone: '24 Hour Warning',
      timeLeft: oneDayBefore - now
    };
  } else if (now < oneHourBefore) {
    return {
      milestone: '1 Hour Warning',
      timeLeft: oneHourBefore - now
    };
  } else {
    return {
      milestone: 'Season End',
      timeLeft: endTime - now
    };
  }
}

/**
 * Hook for real-time season countdown
 * Usage: import { useSeasonCountdown } from './seasonCountdown';
 * Note: This function should be used in a separate hook file due to React import requirements
 */