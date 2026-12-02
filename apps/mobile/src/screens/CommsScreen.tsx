/**
 * Comms — the Feed tab, restructured (comms-hub proposal v0.3 §1). ONE tab,
 * channels inside it: Galaxy (the feed + your dispatches), Corp, Hails and
 * Leaderboards (with the season selector). Channel chips carry their unread
 * counts; the tab bar dot is the sum. The bottom bar stays four tabs.
 *
 * 3.0 E5: the channel chips are THE SegmentedTabs strip (badges = unread).
 * 3.0 E6a (#512): Corp is THE corporations home — always present. In a corp
 * it is Chat · Members · Assets · Manage; without one it is discovery
 * (Invitations · Browse · Create). The old Ship › Corps tab is gone.
 */
import React, { useEffect, useState } from 'react';
import { View, StyleSheet, ImageBackground } from 'react-native';
import { FeedScreen } from './FeedScreen';
import { CorpSurface } from '../components/comms/CorpSurface';
import { LeaderboardsPanel } from '../components/comms/LeaderboardsPanel';
import { HailsChannel } from '../components/comms/HailsChannel';
import { useGalaxy } from '../contexts/GalaxyContext';
import { hailsList } from '../../services/hails';
import { useCorporation } from '../contexts/CorporationContext';
import { onCommsUnread, refreshCommsUnread, type CommsUnread } from '../../services/commsBadge';
import { SegmentedTabs, type SegmentedTab } from '../components/ui';
import { SPACING } from '../theme';

type Channel = 'galaxy' | 'corp' | 'hails' | 'leaderboards';

export const CommsScreen: React.FC<{ isVisible: boolean }> = ({ isVisible }) => {
  const { corporation } = useCorporation();
  const inCorp = !!corporation;
  const [channel, setChannel] = useState<Channel>('galaxy');
  const [unread, setUnread] = useState<CommsUnread | null>(null);
  useEffect(() => onCommsUnread(setUnread), []);
  const { currentGalaxy } = useGalaxy();
  // The Hails chip exists only when the season runs hails (chat.enabled.hails)
  // — a chip that opens onto "closed this season" is a dead button.
  const [hailsEnabled, setHailsEnabled] = useState(false);
  useEffect(() => {
    if (!isVisible) return;
    let cancelled = false;
    void hailsList().then((res) => {
      if (!cancelled && res?.ok) setHailsEnabled(res.data.enabled !== false);
    });
    return () => {
      cancelled = true;
    };
  }, [isVisible, currentGalaxy?.galaxyId]);
  useEffect(() => {
    if (isVisible) void refreshCommsUnread();
  }, [isVisible]);
  useEffect(() => {
    if (!hailsEnabled && channel === 'hails') setChannel('galaxy');
  }, [hailsEnabled, channel]);

  const chips: Array<SegmentedTab<Channel>> = [
    { id: 'galaxy', label: 'Galaxy', emoji: '📡', badge: (unread?.galaxy ?? 0) + (unread?.mentions ?? 0) },
    // The Corp chip is permanent (E6a): its badge is the corp-chat unread,
    // which only exists while you are in one.
    { id: 'corp', label: 'Corp', emoji: '🏛️', badge: inCorp ? (unread?.corp ?? 0) : 0 },
    ...(hailsEnabled ? [{ id: 'hails' as const, label: 'Hails', emoji: '📻', badge: unread?.hails ?? 0 }] : []),
    { id: 'leaderboards', label: 'Leaderboards', emoji: '🏆' },
  ];

  return (
    <ImageBackground
      source={require('../../assets/backgrounds/feed.webp')}
      style={styles.backgroundImage}
      imageStyle={styles.backgroundImageStyle}
    >
      <View style={styles.container}>
        {/* Side-scrolling, never wrapping: at large text sizes "Leaderboards"
            broke onto a second line inside a flex:1 chip. */}
        <SegmentedTabs<Channel> tabs={chips} active={channel} onChange={setChannel} style={styles.strip} />

        {/* Keep-alive: Galaxy stays mounted so its live tail keeps running
            while another channel is up; the others mount on first visit. */}
        <View style={[styles.channel, { display: channel === 'galaxy' ? 'flex' : 'none' }]}>
          <FeedScreen visible={isVisible && channel === 'galaxy'} />
        </View>
        {/* Corp mounts while its chip is up; the surface decides discovery vs member tabs. */}
        {channel === 'corp' && (
          <View style={styles.channel}>
            <CorpSurface visible={isVisible} />
          </View>
        )}
        {/* Keep-alive once opened: its live tail keeps threads fresh while another channel is up. */}
        {hailsEnabled && (
          <View style={[styles.channel, { display: channel === 'hails' ? 'flex' : 'none' }]}>
            <HailsChannel visible={isVisible && channel === 'hails'} galaxyId={currentGalaxy?.galaxyId ?? null} />
          </View>
        )}
        {channel === 'leaderboards' && (
          <View style={styles.channel}>
            <LeaderboardsPanel visible={isVisible} />
          </View>
        )}
      </View>
    </ImageBackground>
  );
};

const styles = StyleSheet.create({
  backgroundImage: { flex: 1 },
  backgroundImageStyle: { opacity: 0.35 },
  container: { flex: 1 },
  strip: { marginHorizontal: SPACING.LG, marginTop: SPACING.XS, marginBottom: SPACING.SM },
  channel: { flex: 1 },
});
