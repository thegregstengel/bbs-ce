import React, { useState, useEffect } from 'react';
import { StyleSheet, Text } from 'react-native';
import { useToast } from '../../contexts/ToastContext';
import { getCurrentSeasonAnywhere, discoverAllSeasons } from '../../../services/screenData';
import { leaveSeasonAnywhere } from '../../../services/actions';
import { SeasonBrowser } from './SeasonBrowser';
import { SeasonCountdown } from './SeasonCountdown';
import { COLORS, TEXT } from '../../theme';
import { EmptyState, LoadingState, Panel, Row } from '../ui';

interface SeasonManagementCardProps {
  onRefresh?: () => void;
}

/**
 * SeasonManagementCard (3.0 E5, registry key `settings.season`) — ONE Panel:
 * the current season as a Row, the live countdown as the Panel value, Browse
 * / Leave / Refresh as Rows. Same loads and the same destructive confirm.
 */
export const SeasonManagementCard: React.FC<SeasonManagementCardProps> = ({
  onRefresh
}) => {
  const { toast, confirm } = useToast();
  const [loading, setLoading] = useState(true);
  const [currentSeason, setCurrentSeason] = useState<any>(null);
  const [availableCount, setAvailableCount] = useState(0);
  const [showBrowser, setShowBrowser] = useState(false);

  const loadSeasonData = async () => {
    try {
      setLoading(true);

      // The season browser count must match what SeasonBrowser will show.
      const { currentSeason: season } = await getCurrentSeasonAnywhere();
      setCurrentSeason(season);
      const all = await discoverAllSeasons().catch(() => []);
      setAvailableCount(all.length);
    } catch (error) {
      console.error('Error loading season data:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSeasonData();
  }, []);

  const handleLeaveSeason = () => {
    if (!currentSeason) return;

    confirm({
      title: 'Leave Season',
      message: `Are you sure you want to leave "${currentSeason.name}"?\n\nWARNING: You cannot rejoin this season after leaving!`,
      confirmText: 'Leave Season',
      destructive: true,
      onConfirm: async () => {
        try {
          await leaveSeasonAnywhere(currentSeason.id, 'Manual leave from settings');
          toast.success('Success', 'You have left the season');
          await loadSeasonData();
          onRefresh?.();
        } catch (error: any) {
          toast.error('Error', error.message || 'Failed to leave season');
        }
      },
    });
  };


  if (loading) {
    return <LoadingState panels={1} />;
  }

  return (
    <>
      <Panel
        title="Season"
        panelKey="settings.season"
        emoji="🎮"
        accent="attention"
        value={
          currentSeason?.endDate ? (
            <SeasonCountdown endDate={currentSeason.endDate} compact style={styles.countdown} seasonStatus={currentSeason.status} />
          ) : undefined
        }
      >
        {/* Current Season Info */}
        {currentSeason ? (
          <Row
            emoji="🌌"
            title={currentSeason.name}
            detail={`Players: ${currentSeason.currentPlayers}/${currentSeason.maxPlayers} • Galaxy: ${currentSeason.galaxyId}`}
          />
        ) : (
          <EmptyState
            text={
              availableCount > 0
                ? `Not currently in a season — ${availableCount} season${availableCount !== 1 ? 's' : ''} available to join`
                : 'Not currently in a season — no seasons available'
            }
          />
        )}

        {/* Action rows */}
        <Row emoji="🔍" title="Browse Seasons" value={`${availableCount}`} onPress={() => setShowBrowser(true)} />
        {currentSeason && (
          <Row emoji="🚪" title="Leave Current Season" detail="You cannot rejoin after leaving" action={{ label: 'Leave', onPress: handleLeaveSeason, tone: 'danger' }} />
        )}
        <Row
          emoji="↻"
          title="Refresh"
          onPress={() => {
            loadSeasonData();
            onRefresh?.();
          }}
        />
      </Panel>

      {/* Pages */}
      <SeasonBrowser
        visible={showBrowser}
        onClose={() => setShowBrowser(false)}
        onSeasonJoined={() => {
          setShowBrowser(false);
          loadSeasonData();
          onRefresh?.();
        }}
      />
    </>
  );
};

const styles = StyleSheet.create({
  countdown: { ...TEXT.PANEL_VALUE, color: COLORS.GOLD },
});
