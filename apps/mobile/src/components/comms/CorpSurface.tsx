import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useCorporation } from '../../contexts/CorporationContext';
import { useCutscene } from '../../contexts/CutsceneContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { CorpAssetsTab } from '../corporations/CorpAssetsTab';
import { CorpDiscovery } from '../corporations/CorpDiscovery';
import { CorpManageTab } from '../corporations/CorpManageTab';
import { CorpMembersTab } from '../corporations/CorpMembersTab';
import { LoadingState, SegmentedTabs } from '../ui';
import { CorpChannel } from './CorpChannel';

/**
 * CorpSurface (3.0 E6a, #512) — Comms › Corp is THE one home for
 * corporations (issue #512, first bullet; Ship › Corps is gone).
 *
 * - No corp: the whole surface is discovery (Invitations · Browse · Create),
 *   no sub-tabs — there is nothing else to show, and the chip stays so a
 *   player always knows where corps live.
 * - In a corp: header (name + "N of M online") over SegmentedTabs
 *   Chat · Members · Assets · Manage. Chat = CorpChannel; the other three
 *   are the member Panels split by concern (components/corporations/).
 *
 * Mounted by CommsScreen only while the Corp chip is active. Presence
 * polling lives here (the header is shown on every sub-tab); the chat's
 * read-mark/refresh effects stay in CorpChannel and so run only on Chat —
 * reading the roster never marks chat read.
 */
type CorpTab = 'chat' | 'members' | 'assets' | 'manage';

const TABS: ReadonlyArray<{ id: CorpTab; label: string; emoji: string }> = [
  { id: 'chat', label: 'Chat', emoji: '💬' },
  { id: 'members', label: 'Members', emoji: '👥' },
  { id: 'assets', label: 'Assets', emoji: '🏦' },
  { id: 'manage', label: 'Manage', emoji: '⚙️' },
];

// Corp-enter cut-scene (issue #828): once per SESSION on the first visit to
// the corp hub. Module-scoped because this surface unmounts with its chip.
let corpScenePlayed = false;

export const CorpSurface: React.FC<{ visible: boolean }> = ({ visible }) => {
  const { corporation, isInCorp, loading, presence, refreshPresence } = useCorporation();
  const { playCutscene } = useCutscene();
  const [tab, setTab] = useState<CorpTab>('chat');

  useEffect(() => {
    if (visible && !corpScenePlayed) {
      corpScenePlayed = true;
      void playCutscene('corp-enter');
    }
  }, [visible, playCutscene]);

  // "N of M online" stays fresh (60s) while any corp sub-tab is on screen.
  useEffect(() => {
    if (!visible || !isInCorp) return;
    void refreshPresence();
    const t = setInterval(() => void refreshPresence(), 60_000);
    return () => clearInterval(t);
  }, [visible, isInCorp, refreshPresence]);

  if (loading || (isInCorp && !corporation)) {
    return (
      <View style={styles.pad}>
        <LoadingState panels={2} />
      </View>
    );
  }

  if (!isInCorp || !corporation) {
    return (
      <ScrollView style={styles.scroller} contentContainerStyle={styles.pad} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        <CorpDiscovery />
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={1}>🏛️ {corporation.name}</Text>
        <Text style={styles.presence}>{presence ? `${presence.online} of ${presence.total} online` : ''}</Text>
      </View>

      <SegmentedTabs<CorpTab> tabs={TABS} active={tab} onChange={setTab} style={styles.tabs} />

      {tab === 'chat' && <CorpChannel visible={visible} />}
      {tab !== 'chat' && (
        <ScrollView style={styles.scroller} contentContainerStyle={styles.pad} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {tab === 'members' && <CorpMembersTab />}
          {tab === 'assets' && <CorpAssetsTab />}
          {tab === 'manage' && <CorpManageTab />}
        </ScrollView>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6, paddingHorizontal: SPACING.MD },
  title: { ...TEXT.PANEL_TITLE, flexShrink: 1 },
  presence: { ...TEXT.DIM, color: COLORS.TEAL, flex: 1 },
  tabs: { marginBottom: SPACING.SM, marginHorizontal: SPACING.MD },
  scroller: { flex: 1 },
  pad: { paddingHorizontal: SPACING.MD, paddingTop: SPACING.XS, paddingBottom: SPACING.XXL },
});
