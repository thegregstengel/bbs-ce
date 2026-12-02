import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Modal,
  TextInput,
  ScrollView,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { AvailableSeasonInfo } from '../../../services/seamTypes';
import { discoverAllSeasons, getCurrentSeasonAnywhere, joinSeasonAnywhere } from '../../../services/screenData';
import { useToast } from '../../contexts/ToastContext';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { playerUpdateProfile } from '../../../services/actions';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT, withAlpha, type AccentKey } from '../../theme';
import { BoundedModalCard, EmptyState, LoadingState, Panel, Row, StatusBanner, SubScreen } from '../ui';

// Client-side display-name rule: 3–20 chars, letters/numbers/spaces only.
const DISPLAY_NAME_REGEX = /^[A-Za-z0-9 ]{3,20}$/;

interface SeasonBrowserProps {
  visible: boolean;
  onClose: () => void;
  onSeasonJoined?: (seasonId: string) => void;
}

/** Season status → accent meaning + glyph (one table, no per-status colours). */
const STATUS: Record<string, { accent: AccentKey; emoji: string }> = {
  creating: { accent: 'info', emoji: '🌌' },
  failed: { accent: 'danger', emoji: '💥' },
  active: { accent: 'economy', emoji: '🟢' },
  upcoming: { accent: 'federation', emoji: '🔵' },
  ending: { accent: 'attention', emoji: '🟠' },
  finalizing: { accent: 'attention', emoji: '🟠' },
  ended: { accent: 'info', emoji: '⚫' },
};

/**
 * SeasonBrowser (3.0 E5) — "Browse Seasons" as a full-screen SubScreen page
 * (← Settings), one Panel per season, Join as the Panel's action row; the
 * force-rename prompt (#1227) is a BoundedModalCard. Same discovery, join
 * and rename-retry paths as before.
 */
export const SeasonBrowser: React.FC<SeasonBrowserProps> = ({
  visible,
  onClose,
  onSeasonJoined
}) => {
  const insets = useSafeAreaInsets();
  const { toast, confirm } = useToast();
  const { playerProfile } = usePlayerProfile();
  const [seasons, setSeasons] = useState<AvailableSeasonInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [currentSeason, setCurrentSeason] = useState<any>(null);
  const [joiningSeasonId, setJoiningSeasonId] = useState<string | null>(null);

  // Force-rename modal state (#1227): shown when the display name is already
  // taken in the target galaxy so the player can pick a new name and retry.
  const [renameVisible, setRenameVisible] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [pendingSeason, setPendingSeason] = useState<AvailableSeasonInfo | null>(null);


  const loadSeasons = async (isRefresh = false) => {
    try {
      if (isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      // Get current season first — extract from wrapper
      const result = await getCurrentSeasonAnywhere();
      setCurrentSeason(result.currentSeason);

      // Get available seasons
      const available = await discoverAllSeasons();

      setSeasons(available || []);

    } catch (error) {
      console.error('Failed to load seasons:', error);
      toast.error('Error', 'Failed to load available seasons');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (visible) {
      loadSeasons();
    }
  }, [visible]);

  const handleJoinSeason = async (season: AvailableSeasonInfo) => {
    if (currentSeason) {
      toast.warning('Already in Season', `You are currently in "${currentSeason.name}". You must leave your current season before joining a new one.`);
      return;
    }

    confirm({
      title: 'Join Season',
      // The blurb line is OPTIONAL — a season without one shows no empty row
      // rather than filler. (It used to print the internal codename.)
      message: `Join "${season.name}"?\n${season.description ? `\n${season.description}\n` : ''}\nPlayers: ${season.currentPlayers}/${season.maxPlayers}`,
      confirmText: 'Join',
      onConfirm: async () => {
        try {
          setJoiningSeasonId(season.id);
          await joinSeasonAnywhere({ id: season.id }, playerProfile?.displayName || undefined);
          toast.success('Success', `Joined season "${season.name}"!`);
          onSeasonJoined?.(season.id);
          onClose();
        } catch (error: any) {
          // Backend (#1203) rejects a name collision with a message containing
          // "taken in this galaxy". Prompt for a new name inline and retry.
          if (isNameTakenError(error)) {
            setPendingSeason(season);
            setRenameValue('');
            setRenameError(null);
            setRenameVisible(true);
          } else {
            toast.error('Failed to Join', error.message || 'Unknown error');
          }
        } finally {
          setJoiningSeasonId(null);
        }
      },
    });
  };

  const isNameTakenError = (error: any): boolean =>
    typeof error?.message === 'string' &&
    error.message.includes('taken in this galaxy');

  // Join the season directly (no confirm dialog) — used after a rename retry.
  const joinSeasonDirect = async (season: AvailableSeasonInfo, handle?: string) => {
    setJoiningSeasonId(season.id);
    try {
      await joinSeasonAnywhere({ id: season.id }, handle ?? (playerProfile?.displayName || undefined));
      toast.success('Success', `Joined season "${season.name}"!`);
      onSeasonJoined?.(season.id);
      onClose();
    } finally {
      setJoiningSeasonId(null);
    }
  };

  const handleRenameSubmit = async () => {
    const name = renameValue.trim();
    if (!DISPLAY_NAME_REGEX.test(name)) {
      setRenameError('Name must be 3–20 characters — letters, numbers, and spaces only.');
      return;
    }

    const season = pendingSeason;
    if (!season) {
      setRenameVisible(false);
      return;
    }

    try {
      setRenaming(true);
      setRenameError(null);

      // pg seasons: the new name rides the join itself — no legacy profile write.
      if ((season as { platform?: string }).platform === 'pg') {
        setRenameVisible(false);
        await joinSeasonDirect(season, name);
        return;
      }

      const result = await playerUpdateProfile({ displayName: name });
      if (!result?.ok) {
        setRenameError(result?.message || 'Could not update your name. Try another.');
        return;
      }

      // Name updated — close the prompt and retry the join.
      setRenameVisible(false);
      await joinSeasonDirect(season);
      setPendingSeason(null);
    } catch (error: any) {
      // If the new name is also taken, keep prompting; otherwise surface a toast.
      if (isNameTakenError(error)) {
        setRenameError('That name is also taken in this galaxy. Choose another.');
        setRenameVisible(true);
      } else {
        toast.error('Failed to Join', error.message || 'Unknown error');
      }
    } finally {
      setRenaming(false);
    }
  };

  const handleRenameCancel = () => {
    if (renaming) return;
    setRenameVisible(false);
    setPendingSeason(null);
    setRenameValue('');
    setRenameError(null);
  };

  const renderSeason = (season: AvailableSeasonInfo) => {
    const isJoinable = season.canJoin && !currentSeason;
    const isJoining = joiningSeasonId === season.id;
    const status = STATUS[season.status] ?? { accent: 'info' as AccentKey, emoji: '⚪' };

    return (
      <Panel
        key={season.id}
        title={season.name}
        emoji={status.emoji}
        accent={status.accent}
        subtitle={season.description || undefined}
        value={<Text style={[styles.statusText, { color: ACCENT[status.accent] }]}>{season.status.toUpperCase()}</Text>}
        style={!isJoinable ? styles.seasonDisabled : undefined}
        onPress={isJoinable && !isJoining ? () => handleJoinSeason(season) : undefined}
      >
        <Row title="Players" value={`${season.currentPlayers} / ${season.maxPlayers}`} />
        <Row title="Size" value={`${season.size} sectors`} />
        {season.pvpEnabled !== undefined && <Row title="PvP" value={season.pvpEnabled ? 'Enabled' : 'Disabled'} />}

        {season.features && season.features.length > 0 && (
          <View style={styles.featuresContainer}>
            {season.features.slice(0, 3).map((feature, index) => (
              <View key={index} style={styles.featureBadge}>
                <Text style={styles.featureText}>{feature}</Text>
              </View>
            ))}
            {season.features.length > 3 && (
              <Text style={styles.moreFeatures}>+{season.features.length - 3} more</Text>
            )}
          </View>
        )}

        {season.status === 'creating' && (
          <StatusBanner accent="info" emoji="🌌" title="Galaxy Generation in Progress" detail="2–5 minutes" style={styles.innerBanner} />
        )}

        {season.status === 'failed' && (
          <StatusBanner accent="danger" emoji="💥" title="This galaxy could not be created" detail="Pick another season" style={styles.innerBanner} />
        )}

        {/* Join / status row */}
        {season.canJoin && !currentSeason ? (
          <TouchableOpacity
            style={[styles.joinButton, isJoining && styles.joinButtonDisabled]}
            onPress={() => handleJoinSeason(season)}
            disabled={isJoining}
            accessibilityRole="button"
            accessibilityLabel={`Join ${season.name}`}
          >
            {isJoining
              ? <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} />
              : <Text style={styles.joinButtonText}>Join Season</Text>
            }
          </TouchableOpacity>
        ) : season.canJoin && currentSeason ? (
          <Text style={styles.cantJoinText}>Leave your current season to join this one</Text>
        ) : season.status !== 'creating' && season.status !== 'failed' ? (
          <Text style={styles.cantJoinText}>{season.reason || 'Cannot join this season'}</Text>
        ) : null}
      </Panel>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={[styles.root, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}>
        <SubScreen
          title="Browse Seasons"
          emoji="🔍"
          subtitle={currentSeason ? `Currently in: ${currentSeason.name}` : 'Pick a galaxy to join'}
          value={seasons.length || undefined}
          onBack={onClose}
          backLabel="Settings"
          scroll={false}
        >
          {loading ? (
            <View style={styles.pad}>
              <LoadingState panels={3} />
            </View>
          ) : (
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={[styles.pad, { paddingBottom: insets.bottom + SPACING.LG }]}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={() => loadSeasons(true)}
                  colors={[COLORS.TEAL]}
                  tintColor={COLORS.TEAL}
                />
              }
            >
              {currentSeason && (
                <StatusBanner accent="federation" emoji="🌌" title={`Currently in: ${currentSeason.name}`} detail="Leave your current season to join a new one" />
              )}
              {seasons.length === 0 ? (
                <Panel title="No seasons available" emoji="🌌" accent="info">
                  <EmptyState text="Check back later for new seasons" />
                </Panel>
              ) : (
                seasons.map(renderSeason)
              )}
            </ScrollView>
          )}
        </SubScreen>
      </View>

      {/* Force-rename prompt (#1227): display name already taken in this galaxy */}
      <BoundedModalCard
        visible={renameVisible}
        {...(renaming ? { dismissable: false as const } : { onClose: handleRenameCancel })}
        title="Choose a New Name"
        closeLabel="Cancel"
        cardStyle={styles.renameCard}
        footer={
          <View style={styles.renameButtons}>
            <TouchableOpacity
              style={styles.renameCancelButton}
              onPress={handleRenameCancel}
              disabled={renaming}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
            >
              <Text style={styles.renameCancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.renameConfirmButton, renaming && styles.joinButtonDisabled]}
              onPress={handleRenameSubmit}
              disabled={renaming}
              accessibilityRole="button"
              accessibilityLabel="Rename and join"
            >
              {renaming
                ? <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} />
                : <Text style={styles.renameConfirmText}>Rename & Join</Text>
              }
            </TouchableOpacity>
          </View>
        }
      >
        <Text style={styles.renameSubtitle}>
          That display name is already taken in this galaxy. Pick a new name to join
          {pendingSeason ? ` "${pendingSeason.name}"` : ''}.
        </Text>

        <TextInput
          style={styles.renameInput}
          value={renameValue}
          onChangeText={(text) => {
            setRenameValue(text);
            if (renameError) setRenameError(null);
          }}
          placeholder="New display name"
          placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
          autoFocus
          autoCorrect={false}
          maxLength={20}
          editable={!renaming}
          returnKeyType="done"
          onSubmitEditing={handleRenameSubmit}
          accessibilityLabel="New display name"
        />
        <Text style={styles.renameCharCount}>{renameValue.trim().length}/20</Text>

        {renameError && <Text style={styles.renameErrorText}>{renameError}</Text>}
      </BoundedModalCard>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.BACKGROUND,
  },
  scroll: { flex: 1 },
  pad: { padding: SPACING.LG },
  seasonDisabled: {
    opacity: 0.6,
  },
  statusText: { ...TEXT.PANEL_VALUE, fontSize: 11, letterSpacing: 1 },
  innerBanner: { marginTop: SPACING.SM, marginBottom: 0 },
  featuresContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: SPACING.SM,
  },
  featureBadge: {
    backgroundColor: withAlpha(COLORS.GREEN, 0.15),
    paddingHorizontal: SPACING.SM,
    paddingVertical: 4,
    borderRadius: RADIUS.SM,
    marginRight: SPACING.SM,
    marginBottom: SPACING.SM,
  },
  featureText: {
    color: COLORS.GREEN,
    fontSize: 12,
  },
  moreFeatures: {
    ...TEXT.DIM,
    fontSize: 12,
    alignSelf: 'center',
  },
  joinButton: {
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingVertical: 10,
    alignItems: 'center',
    marginTop: 10,
  },
  joinButtonDisabled: {
    opacity: 0.5,
  },
  joinButtonText: {
    ...TEXT.BUTTON,
  },
  cantJoinText: {
    ...TEXT.ROW_DETAIL,
    color: COLORS.RED,
    fontSize: 13,
    textAlign: 'center',
    marginTop: 10,
  },
  renameCard: {
    ...SURFACE.modal,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.TEAL,
  },
  renameSubtitle: {
    ...TEXT.BODY,
    fontSize: 14,
    marginBottom: SPACING.MD,
    lineHeight: 20,
  },
  renameInput: {
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: withAlpha(COLORS.TEAL, 0.3),
    color: COLORS.TEXT_PRIMARY,
    fontSize: 15,
    padding: SPACING.MD,
  },
  renameCharCount: {
    ...TEXT.DIM,
    color: COLORS.TEXT_TERTIARY,
    textAlign: 'right',
    marginTop: 4,
  },
  renameErrorText: {
    color: COLORS.RED,
    fontSize: 13,
    marginTop: 4,
    marginBottom: 4,
  },
  renameButtons: {
    flexDirection: 'row',
    gap: SPACING.MD,
    marginTop: SPACING.MD,
  },
  renameCancelButton: {
    flex: 1,
    paddingVertical: SPACING.MD,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    alignItems: 'center',
  },
  renameCancelText: {
    ...TEXT.ROW_TITLE,
    color: COLORS.TEXT_SECONDARY,
    fontSize: 15,
  },
  renameConfirmButton: {
    flex: 1,
    paddingVertical: SPACING.MD,
    borderRadius: RADIUS.SM,
    backgroundColor: COLORS.TEAL,
    alignItems: 'center',
  },
  renameConfirmText: {
    ...TEXT.BUTTON,
    fontSize: 15,
  },
});
