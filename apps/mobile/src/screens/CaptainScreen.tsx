import React from 'react';
import { Modal, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SubScreen } from '../components/ui';
import { StatsPanel } from '../components/captain/StatsPanel';
import { TrophyCasePanel } from '../components/captain/TrophyCasePanel';
import { UnlockLadderPanel } from '../components/captain/UnlockLadderPanel';
import { MailPanel } from '../components/captain/MailPanel';
import { LayoutPanels } from '../contexts/UiLayoutContext';
import { COLORS } from '../theme';

/**
 * CaptainScreen (3.0 E6b, #512) — the Captain page: a full-screen page on
 * the SubScreen shell, opened by tapping the captain's name in the HeaderBar.
 * Title = captain name · subtitle = the rank line · value = level.
 *
 * Addressable Panels, rendered THROUGH the player's `captain` layout
 * (3.0 E8, #514 — order + hidden come from the record):
 *
 *   captain.stats      StatsPanel        (was Settings › Player Stats)
 *   captain.trophies   TrophyCasePanel   (was Settings › Trophy Case)
 *   captain.ladder     UnlockLadderPanel (the Captain's Log ladder, shared)
 *   captain.mail       MailPanel         (was Settings › Communications; locked)
 *
 * Lazy by construction: the body mounts only while the page is open, so its
 * reads (`progression.nextUnlocks`, `mail.list`, the legacy awards doc) fire
 * on open and never while the page is closed.
 */
export interface CaptainScreenProps {
  visible: boolean;
  onClose: () => void;
  displayName: string;
  /** "Rank · L12 · Legend 3" — the HeaderBar's own rank line. */
  rankLine?: string;
  level?: number;
  /** The player's XP — re-reads the ladder after anything that earns XP. */
  xp?: number;
}

export const CaptainScreen: React.FC<CaptainScreenProps> = ({ visible, onClose, displayName, rankLine, level, xp }) => {
  const insets = useSafeAreaInsets();

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <SubScreen
          title={displayName}
          emoji="🧑‍🚀"
          subtitle={rankLine || undefined}
          value={level !== undefined ? `L${level}` : undefined}
          onBack={onClose}
          backLabel="Back"
          testID="captain-screen"
        >
          {visible && (
            <LayoutPanels
              tab="captain"
              renderers={{
                'captain.stats': () => <StatsPanel />,
                'captain.trophies': () => <TrophyCasePanel />,
                'captain.ladder': () => <UnlockLadderPanel refreshKey={xp ?? 0} />,
                'captain.mail': () => <MailPanel />,
              }}
            />
          )}
        </SubScreen>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.BACKGROUND },
});
