import React, { useState, useEffect } from 'react';
import { Text, StyleSheet, TouchableOpacity } from 'react-native';
import { getPlayerPublicProfileAnywhere } from '../../../services/screenData';
import { normalizePublicProfile, PlayerStatsData } from '../../types/player-stats';
import { PlayerStatsDisplay } from './PlayerStatsDisplay';
import { BoundedModalCard } from '../BoundedModalCard';
import { ErrorState, LoadingState } from '../ui';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';

interface PlayerProfileModalProps {
  visible: boolean;
  playerId: string | null;
  onClose: () => void;
}

/** Another captain's public profile (3.0 E5: tokens only, `=` unchanged). */
export const PlayerProfileModal: React.FC<PlayerProfileModalProps> = ({ visible, playerId, onClose }) => {
  const [stats, setStats] = useState<PlayerStatsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible && playerId) {
      loadProfile(playerId);
    } else {
      setStats(null);
      setError(null);
    }
  }, [visible, playerId]);

  const loadProfile = async (id: string) => {
    setLoading(true);
    setError(null);
    try {
      const response = await getPlayerPublicProfileAnywhere({ playerId: id });
      if (response.ok) {
        setStats(normalizePublicProfile(response.data));
      } else {
        setError(response.message || 'Failed to load profile');
      }
    } catch {
      setError('Failed to load profile');
    } finally {
      setLoading(false);
    }
  };

  // The profile grows with every honor/insignia/role tier a captain earns —
  // BoundedModalCard scrolls the body and pins Close in the header AND the
  // footer (an unbounded card pushed Close off-screen; web players had to
  // refresh the tab to escape).
  return (
    <BoundedModalCard
      visible={visible}
      onClose={onClose}
      title="Captain Profile"
      closeLabel="Close player profile"
      cardStyle={styles.card}
      footer={
        <TouchableOpacity
          style={styles.closeButton}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close player profile"
        >
          <Text style={styles.closeButtonText}>Close</Text>
        </TouchableOpacity>
      }
    >
      {loading && <LoadingState panels={2} />}

      {error && <ErrorState message={error} />}

      {stats && !loading && <PlayerStatsDisplay stats={stats} />}
    </BoundedModalCard>
  );
};

const styles = StyleSheet.create({
  card: {
    ...SURFACE.modal,
    maxWidth: 400,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.TEAL,
  },
  closeButton: {
    marginTop: SPACING.MD,
    backgroundColor: COLORS.SURFACE_RAISED,
    paddingVertical: 10,
    borderRadius: RADIUS.SM,
    alignItems: 'center',
  },
  closeButtonText: {
    ...TEXT.ROW_TITLE,
    color: COLORS.TEAL,
  },
});
