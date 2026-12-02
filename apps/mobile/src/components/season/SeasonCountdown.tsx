import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT, withAlpha } from '../../theme';

interface SeasonCountdownProps {
  endDate: any; // Firestore timestamp or Date
  onSeasonEnd?: () => void;
  style?: any;
  compact?: boolean;
  seasonStatus?: string; // Optional season status to make smarter decisions
}

/** The season clock — unchanged parsing + states (3.0 E5: tokens only). */
export const SeasonCountdown: React.FC<SeasonCountdownProps> = ({
  endDate,
  onSeasonEnd,
  style,
  compact = false,
  seasonStatus
}) => {
  const [timeLeft, setTimeLeft] = useState<{
    days: number;
    hours: number;
    minutes: number;
    seconds: number;
    total: number;
  } | null>(null);

  useEffect(() => {
    const calculateTimeLeft = () => {
      // Handle various date formats from Firestore
      let end: Date;
      if (!endDate) {
        console.warn('SeasonCountdown: No endDate provided');
        setTimeLeft({ days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 });
        return;
      }

      try {
        if (endDate.toDate) {
          // Firestore Timestamp
          end = endDate.toDate();
        } else if (endDate.seconds || endDate._seconds) {
          // Firestore timestamp object with seconds field (can be either seconds or _seconds)
          const seconds = endDate.seconds || endDate._seconds;
          // Check if seconds value is reasonable (between year 2000 and 2100)
          const MIN_TIMESTAMP = 946684800; // Jan 1, 2000
          const MAX_TIMESTAMP = 4102444800; // Jan 1, 2100

          if (seconds < MIN_TIMESTAMP || seconds > MAX_TIMESTAMP) {
            console.warn('SeasonCountdown: Invalid timestamp seconds:', seconds);
            // Default to 30 days from now if timestamp is invalid
            end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          } else {
            end = new Date(seconds * 1000);
          }
        } else if (typeof endDate === 'string') {
          // String date
          end = new Date(endDate);
        } else if (typeof endDate === 'number') {
          // Numeric timestamp - could be seconds or milliseconds
          if (endDate < 10000000000) {
            // Likely seconds (before year 2286 in seconds)
            end = new Date(endDate * 1000);
          } else {
            // Likely milliseconds
            end = new Date(endDate);
          }
        } else {
          // Assume it's already a Date object
          end = new Date(endDate);
        }

        // Validate the date
        if (isNaN(end.getTime())) {
          console.warn('SeasonCountdown: Invalid date after parsing:', endDate);
          // Default to 30 days from now if date is invalid
          end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        }
      } catch (error) {
        console.error('SeasonCountdown: Error parsing date:', error, endDate);
        // Default to 30 days from now on any error
        end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      }

      const now = new Date();
      const difference = end.getTime() - now.getTime();

      // Only log debug info if there's an issue
      if (difference < 0 && seasonStatus === 'active') {
        console.log('SeasonCountdown: Active season with past end date', {
          endDate,
          endFormatted: end.toISOString(),
          now: now.toISOString(),
          difference,
          seasonStatus
        });
      }

      if (difference > 0) {
        const days = Math.floor(difference / (1000 * 60 * 60 * 24));
        const hours = Math.floor((difference / (1000 * 60 * 60)) % 24);
        const minutes = Math.floor((difference / 1000 / 60) % 60);
        const seconds = Math.floor((difference / 1000) % 60);

        setTimeLeft({
          days,
          hours,
          minutes,
          seconds,
          total: difference
        });
      } else {
        setTimeLeft({ days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 });
        onSeasonEnd?.();
      }
    };

    calculateTimeLeft();
    const timer = setInterval(calculateTimeLeft, 1000);

    return () => clearInterval(timer);
  }, [endDate, onSeasonEnd]);

  if (!timeLeft) {
    return null;
  }

  if (timeLeft.total <= 0) {
    // If endDate has passed, check the season status before showing "Season Ended"
    if (seasonStatus === 'ended' || seasonStatus === 'archived' || seasonStatus === 'finalizing') {
      return (
        <View style={[styles.container, style]}>
          <Text style={styles.endedText}>Season Ended</Text>
        </View>
      );
    } else if (seasonStatus === 'creating' || seasonStatus === 'pending') {
      // Season is still being created or pending start
      return (
        <View style={[styles.container, style]}>
          <Text style={styles.pendingText}>Season Starting Soon</Text>
        </View>
      );
    } else if (seasonStatus === 'active' && timeLeft.total < -7 * 24 * 60 * 60 * 1000) {
      // Active season but end date is way in the past (more than 7 days) - likely a data issue
      return (
        <View style={[styles.container, style]}>
          <Text style={styles.activeText}>Season Active</Text>
          <Text style={styles.activeSubtext}>End date pending</Text>
        </View>
      );
    } else {
      // Recently expired (within 7 days) - admin needs to end it
      return (
        <View style={[styles.container, style]}>
          <Text style={styles.expiredText}>Time Expired</Text>
          <Text style={styles.expiredSubtext}>Awaiting season end</Text>
        </View>
      );
    }
  }

  const formatNumber = (num: number) => num.toString().padStart(2, '0');

  if (compact) {
    // Compact format: "2d 14h 23m"
    return (
      <Text style={[styles.compactText, style]}>
        {timeLeft.days > 0 && `${timeLeft.days}d `}
        {timeLeft.hours}h {timeLeft.minutes}m
      </Text>
    );
  }

  // Full format with blocks
  return (
    <View style={[styles.container, style]}>
      <Text style={styles.label}>Season Ends In</Text>
      <View style={styles.timerContainer}>
        {timeLeft.days > 0 && (
          <View style={styles.timeBlock}>
            <Text style={styles.timeNumber}>{formatNumber(timeLeft.days)}</Text>
            <Text style={styles.timeLabel}>DAYS</Text>
          </View>
        )}
        <View style={styles.timeBlock}>
          <Text style={styles.timeNumber}>{formatNumber(timeLeft.hours)}</Text>
          <Text style={styles.timeLabel}>HOURS</Text>
        </View>
        <View style={styles.separator}>
          <Text style={styles.separatorText}>:</Text>
        </View>
        <View style={styles.timeBlock}>
          <Text style={styles.timeNumber}>{formatNumber(timeLeft.minutes)}</Text>
          <Text style={styles.timeLabel}>MINS</Text>
        </View>
        <View style={styles.separator}>
          <Text style={styles.separatorText}>:</Text>
        </View>
        <View style={styles.timeBlock}>
          <Text style={styles.timeNumber}>{formatNumber(timeLeft.seconds)}</Text>
          <Text style={styles.timeLabel}>SECS</Text>
        </View>
      </View>

      {/* Warning if less than 24 hours */}
      {timeLeft.total < 24 * 60 * 60 * 1000 && (
        <View style={styles.warningContainer}>
          <Text style={styles.warningText}>⚠️ Season ending soon!</Text>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    padding: 15,
  },
  label: {
    ...TEXT.ROW_DETAIL,
    fontSize: 14,
    marginBottom: 10,
  },
  timerContainer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  timeBlock: {
    alignItems: 'center',
    marginHorizontal: SPACING.SM,
  },
  timeNumber: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: 28,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  timeLabel: {
    ...TEXT.DIM,
    fontSize: 10,
    marginTop: 4,
  },
  separator: {
    marginHorizontal: 4,
  },
  separatorText: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: 24,
    fontWeight: '700',
  },
  endedText: {
    color: COLORS.RED,
    fontSize: 18,
    fontWeight: '700',
  },
  expiredText: {
    color: COLORS.GOLD,
    fontSize: 16,
    fontWeight: '700',
  },
  expiredSubtext: {
    color: COLORS.GOLD,
    fontSize: 12,
    marginTop: 2,
    opacity: 0.8,
  },
  pendingText: {
    color: COLORS.BLUE,
    fontSize: 16,
    fontWeight: '700',
  },
  activeText: {
    color: COLORS.GREEN,
    fontSize: 16,
    fontWeight: '700',
  },
  activeSubtext: {
    color: COLORS.GREEN,
    fontSize: 12,
    marginTop: 2,
    opacity: 0.8,
  },
  compactText: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: 14,
  },
  warningContainer: {
    marginTop: 10,
    backgroundColor: withAlpha(COLORS.GOLD, 0.2),
    paddingHorizontal: SPACING.MD,
    paddingVertical: 6,
    borderRadius: RADIUS.PILL,
  },
  warningText: {
    color: COLORS.GOLD,
    fontSize: 12,
    fontWeight: '700',
  },
});
