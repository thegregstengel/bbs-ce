import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, StyleSheet, RefreshControl } from 'react-native';
import { getFeedScreenData, toFeedItem, toPostItem } from '../../services/screenData';
import { isPg } from '../../services/backend';
import { subscribeLiveEvents } from '../../services/live';
import { bumpCommsUnread, getCommsUnread, markCommsRead, markMentionsSeen } from '../../services/commsBadge';
import { isBlocked } from '../../services/hails';
import { FEED_ITEM_DELETED_LIVE_EVENT, FEED_REACTION_LIVE_EVENT } from '@bbs/domain';
import {
  chatPost,
  chatReport,
  feedReportAnnouncement,
  feedToggleReaction,
  playerGetAwaySummary,
} from '../../services/actions';
import { AwaySummaryModal, AwaySummary } from '../components/AwaySummaryModal';
import { useToast } from '../contexts/ToastContext';
import { useGalaxy } from '../contexts/GalaxyContext';
import { COLORS, SPACING, TEXT, withAlpha } from '../theme';
import { LoadingState, SegmentedTabs } from '../components/ui';
import { usePanelVisible } from '../contexts/UiLayoutContext';
import { GalaxyFeedItem, type ReportTarget } from '../components/comms/GalaxyFeedItem';
import { GalaxyComposer, type PostRules } from '../components/comms/GalaxyComposer';
import { HighlightsPanel } from '../components/comms/HighlightsPanel';
import { ReportPostSheet } from '../components/comms/ReportPostSheet';

const GALAXY_MESSAGE_LIVE_EVENT = 'GalaxyMessagePosted';

// #1239 QOL-3: show the "While you were away" summary at most once per app
// session (module-level flag survives screen remounts but resets on cold start).
let awaySummaryShownThisSession = false;

type FeedFilter = 'all' | 'game' | 'players';

/**
 * The Galaxy channel of the Comms tab (comms-hub v0.3 §1.1): world events,
 * pinned admin notices, player posts and YOUR OWN dispatches (private-lane
 * rows) in one timeline. `visible` = this channel is on screen, which is
 * what lets it mark its own rows read.
 *
 * 3.0 E5: this screen is the state + live-stream holder; the visible units
 * are addressable components under components/comms/ —
 *   `comms.filter`      SegmentedTabs chips (All · Game · Players)
 *   `comms.composer`    GalaxyComposer (pinned)
 *   `comms.highlights`  HighlightsPanel (collapsible, hideable)
 *   `comms.feed`        GalaxyFeedItem rows
 *   + AwaySummaryModal (BoundedModalCard) and ReportPostSheet (BottomSheet).
 */
export const FeedScreen: React.FC<{ visible?: boolean }> = ({ visible = true }) => {
  const { currentGalaxy } = useGalaxy();
  const { toast } = useToast();
  const highlightsVisible = usePanelVisible('comms.highlights');
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [playerProfile, setPlayerProfile] = useState<any>(null);
  // The live subscription is armed once per galaxy, so it can only ever see
  // the playerProfile that existed at arm time (null, on a cold start). A ref
  // gives the reaction-echo check the CURRENT id without re-subscribing.
  const myPlayerIdRef = React.useRef<string | null>(null);
  // The live handler is armed once per galaxy; it reads visibility through a ref.
  const visibleRef = React.useRef(visible);
  visibleRef.current = visible;
  // Private rows above this id get the unseen dot; moves when the channel is read.
  const [seenWatermark, setSeenWatermark] = useState<number>(() => getCommsUnread().lastSeen.galaxy);
  const [feedItems, setFeedItems] = useState<any[]>([]);

  // Source filter: All | Game | Players (#821)
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('all');

  const [recommendations, setRecommendations] = useState<any[]>([]);

  // #1239 QOL-3: "While you were away" re-entry summary
  const [awaySummary, setAwaySummary] = useState<AwaySummary | null>(null);
  const [showAwaySummary, setShowAwaySummary] = useState(false);

  // Galaxy posts (comms-hub v0.3 §3) — free, inline composer. `postRules` is
  // the SERVER's answer to "may I post": enabled/level/length/blockedReason —
  // the composer never re-derives a rule. The report path below stays for
  // the PlayerAnnouncement rows still inside feed retention.
  const [postRules, setPostRules] = useState<PostRules | null>(null);
  const [postBody, setPostBody] = useState('');
  const [posting, setPosting] = useState(false);
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [reportReason, setReportReason] = useState('');
  const [reporting, setReporting] = useState(false);

  const submitPost = async () => {
    const body = postBody.trim();
    if (!body || posting || !postRules?.canPost) return;
    setPosting(true);
    try {
      const res = await chatPost({ body });
      if (res?.ok) {
        setPostBody('');
        // Prepend now; the live envelope arrives too and dedupes on the id.
        const item = toPostItem(res.data) as any;
        setFeedItems(prev => (prev.some(it => it.id === item.id) ? prev : [item, ...prev]));
      } else if (res?.code === 'CHAT_RATE_LIMITED') {
        const secs = Number(res?.details?.retryAfterSeconds) || 0;
        toast.warning('Slow down', secs > 0 ? `Try again in ${secs}s.` : res?.message || 'Try again in a moment.');
      } else {
        toast.error('Not posted', res?.message ?? 'The galaxy did not take that post');
      }
    } finally {
      setPosting(false);
    }
  };

  const submitReport = async () => {
    const reason = reportReason.trim();
    if (!reportTarget || !reason || reporting) return;
    setReporting(true);
    try {
      // A Galaxy post reports through chat.report (its own id space); an
      // announcement row still inside feed retention through the old path.
      const res =
        reportTarget.type === 'galaxy_post' && reportTarget.postId
          ? await chatReport({ messageId: reportTarget.postId, reason })
          : await feedReportAnnouncement({ eventId: reportTarget.id, reason });
      if (res?.ok) {
        toast.success('Report filed', res.message);
        setReportTarget(null);
        setReportReason('');
      } else {
        toast.error('Report refused', res?.message ?? 'Could not file the report');
      }
    } catch (err: any) {
      toast.error('Report refused', String(err?.message ?? 'Could not file the report'));
    } finally {
      setReporting(false);
    }
  };

  /**
   * Toggle a reaction on one story. The server answers with that item's whole
   * post-toggle truth (every count + my own set), so we patch exactly one
   * item — no refetch, and no local guess about which way the tap went that a
   * failed call could leave stuck.
   */
  const handleToggleReaction = async (feedId: string, reactionType: string) => {
    try {
      const res = await feedToggleReaction({ eventId: feedId, reactionType });
      if (!res?.ok) {
        toast.error('Reaction refused', res?.message ?? 'The relay dropped it');
        return;
      }
      const { reactions, myReactions } = res.data;
      setFeedItems((prev) =>
        prev.map((item) => (item.id === feedId ? { ...item, reactions, myReactions } : item)),
      );
    } catch (err: any) {
      toast.error('Reaction refused', String(err?.message ?? 'The relay dropped it'));
    }
  };

  // The channel is on screen: the newest row on the page (ANY lane — ids are
  // one sequence) is the new watermark, so a dispatch that already scrolled
  // out of the 50-row window can never leave a phantom badge. Dots stay on
  // the rows that were unseen at hydrate until the next load.
  const markGalaxyRead = (items: any[]) => {
    // Posts carry prefixed ids (their own sequence) — only outbox rows move the watermark.
    const newest = items.reduce((max, it) => Math.max(max, it.type === 'galaxy_post' ? 0 : Number(it.id) || 0), 0);
    void markCommsRead('galaxy', newest);
    void markMentionsSeen();
  };

  const loadScreenData = async () => {
    try {
      setLoading(true);
      const response = await getFeedScreenData({ messageLimit: 50 });

      if (response.ok && response.data) {
        const { player, messages, recommendations } = response.data;
        if (player) {
          setPlayerProfile(player);
          myPlayerIdRef.current = player.id ?? null;
        }
        setFeedItems(messages || []);
        setRecommendations(recommendations || []);
        setPostRules(response.data.posting ?? null);
        setSeenWatermark(getCommsUnread().lastSeen.galaxy);
        if (visibleRef.current) markGalaxyRead(messages || []);
      } else {
        console.error('Failed to load feed screen data:', response.message);
        setFeedItems([]);
        setRecommendations([]);
      }
    } catch (err: any) {
      console.error('Error loading feed screen data:', err);
      setFeedItems([]);
      setRecommendations([]);
    } finally {
      setLoading(false);
    }
  };


  // Single load on mount — one call gets player + messages + recommendations
  useEffect(() => {
    loadScreenData();
  }, []);

  // #1239 QOL-3: "While you were away" — fetch the server-computed re-entry
  // summary once per session and pop the modal if there's anything to show.
  useEffect(() => {
    if (awaySummaryShownThisSession) return;
    awaySummaryShownThisSession = true;

    let cancelled = false;
    (async () => {
      try {
        const res = await playerGetAwaySummary();
        if (cancelled) return;
        if (res?.ok && res.data?.hasContent && res.data?.summary) {
          setAwaySummary(res.data.summary as AwaySummary);
          setShowAwaySummary(true);
        }
      } catch (err) {
        console.error('Failed to load away summary:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Clear and reload when galaxy changes
  // Switching onto the Galaxy channel reads what is already loaded.
  useEffect(() => {
    if (visible && !loading) markGalaxyRead(feedItems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  useEffect(() => {
    console.log('FeedScreen: Galaxy changed, clearing feed data');
    setFeedItems([]);
    setRecommendations([]);
    loadScreenData();
  }, [currentGalaxy?.galaxyId]);

  // Real-time tail for new feed messages.
  useEffect(() => {
    // NEVER gate this on a uid: on pg, `playerProfile` here is the pg player
    // row (id/handle — no `uid`), so a `playerProfile?.uid` guard early-
    // returned forever and the feed had no live tail at all.
    if (!currentGalaxy?.galaxyId) {
      return;
    }

    // The WS live stream IS the feed tail (server filters to
    // this galaxy's public channel + my private channel).
    return subscribeLiveEvents(
      (event) => {
        // Reaction deltas are NOT stories: they carry no outbox row and
        // must never prepend an item. They patch the counts on the item
        // they name, which is how another captain's 🔥 shows up here
        // without a refresh. Our OWN echo is dropped — handleToggleReaction
        // already applied the authoritative answer, and re-applying an
        // older snapshot would make a fast double-tap flicker.
        if (event.eventType === FEED_REACTION_LIVE_EVENT) {
          const p = (event.payload ?? {}) as { eventId?: number; actorPlayerId?: string; reactions?: Record<string, number> };
          if (p.eventId == null) return;
          if (p.actorPlayerId && p.actorPlayerId === myPlayerIdRef.current) return;
          const targetId = String(p.eventId);
          setFeedItems(prev =>
            prev.map(item => (item.id === targetId ? { ...item, reactions: p.reactions ?? {} } : item)),
          );
          return;
        }
        // ONE outbox-row → feed-item adapter (toFeedItem) shared with the
        // screens.feed hydrate path, so a live PlayerAnnouncement lands as
        // a `player_announcement` item — purple card, byline, report
        // button, and visible under the Players filter — immediately,
        // instead of waiting for the next hydrate to reclassify it.
        // Hails are the Hails channel's business (private lane, its own view).
        if (event.eventType === 'HailMessagePosted' || event.eventType === 'HailMessageHidden') return;
        // A moderator (or the report threshold) hid a post: it is gone, now.
        if (event.eventType === 'GalaxyMessageHidden') {
          const gone = `post-${(event.payload ?? {}).messageId}`;
          setFeedItems(prev => prev.filter(item => item.id !== gone));
          return;
        }
        // An admin removed rows (feed.delete / deleteBulk / deleteAnnouncement):
        // drop them here instead of showing a deleted post until the next
        // hydrate. A bulk sweep too big to enumerate says "refetch".
        if (event.eventType === FEED_ITEM_DELETED_LIVE_EVENT) {
          const p = (event.payload ?? {}) as { eventIds?: number[]; refetch?: boolean };
          if (p.refetch) { void loadScreenData(); return; }
          const gone = new Set((p.eventIds ?? []).map(String));
          if (gone.size > 0) {
            setFeedItems(prev => prev.filter(item => !gone.has(item.id)));
            setRecommendations(prev => prev.filter(item => !gone.has(item.id)));
          }
          return;
        }
        // A Galaxy post (not an outbox row): same timeline, prefixed id.
        if (event.eventType === GALAXY_MESSAGE_LIVE_EVENT) {
          const p = (event.payload ?? {}) as any;
          if (isBlocked(p.playerId)) return; // a captain I blocked (v0.3 §5 S5)
          const me = myPlayerIdRef.current;
          const mentionsMe = !!me && Array.isArray(p.mentionedPlayerIds) && p.mentionedPlayerIds.includes(me);
          const post = toPostItem({ id: p.messageId, playerId: p.playerId, handle: p.handle, decoratedHandle: p.decoratedHandle, body: p.body, at: p.at, mentions: p.mentions, mentionsMe }) as any;
          setFeedItems(prev => (prev.some(item => item.id === post.id) ? prev : [post, ...prev]));
          if (mentionsMe) {
            if (visibleRef.current) void markMentionsSeen();
            else bumpCommsUnread('mentions');
          }
          return;
        }
        const newMessage = toFeedItem(event as any) as any;
        setFeedItems(prev => (prev.some(item => item.id === newMessage.id) ? prev : [newMessage, ...prev]));
        // My own dispatch: read now if the channel is on screen, badge it if not.
        if (visibleRef.current) void markCommsRead('galaxy', Number(event.id) || 0);
        else if (event.private) bumpCommsUnread('galaxy');
      },
      (err) => console.error('live feed stream error:', err),
      { galaxyId: currentGalaxy.galaxyId }
    );
  }, [currentGalaxy?.galaxyId]);

  // Determine which items to display — pinned messages always float to top
  const sortedFeedItems = [...feedItems].sort((a, b) => {
    if (a.pinned && !b.pinned) return -1;
    if (!a.pinned && b.pinned) return 1;
    return 0;
  });

  // Source filter: Players = player announcements, Game = everything else
  const displayItems = sortedFeedItems.filter((item) => {
    const isPlayers = item.type === 'player_announcement' || item.type === 'galaxy_post';
    if (feedFilter === 'players') return isPlayers;
    if (feedFilter === 'game') return !isPlayers;
    return true;
  });

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await loadScreenData();
    } catch (err) {
      console.error('Error refreshing feed:', err);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <View style={styles.container}>
      {/* #1239 QOL-3: While You Were Away re-entry summary */}
      <AwaySummaryModal
        visible={showAwaySummary}
        summary={awaySummary}
        onClose={() => setShowAwaySummary(false)}
      />

      {/* Source Filter: All | Game | Players (#821) — `comms.filter` */}
      <SegmentedTabs<FeedFilter>
        variant="chips"
        style={styles.filter}
        tabs={[
          { id: 'all', label: 'All' },
          { id: 'game', label: 'Game' },
          { id: 'players', label: 'Players' },
        ]}
        active={feedFilter}
        onChange={setFeedFilter}
      />

      {/* `comms.composer` — pinned above the list */}
      <GalaxyComposer rules={postRules} body={postBody} onChangeBody={setPostBody} posting={posting} onSubmit={submitPost} />

      <ScrollView
        style={styles.feedList}
        contentContainerStyle={styles.feedContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={COLORS.TEAL}
            colors={[COLORS.TEAL]}
          />
        }
      >
        {loading ? (
          <LoadingState panels={5} />
        ) : (
          <>
            {/* `comms.highlights` — the Galaxy channel's one hideable panel (3.0 E8);
                composer and feed are pinned either side of it, so no order to keep. */}
            {highlightsVisible && <HighlightsPanel items={recommendations} onToggleReaction={isPg() ? handleToggleReaction : undefined} />}

            {/* `comms.feed` */}
            {displayItems.map((item) => (
              <GalaxyFeedItem
                key={item.id}
                item={item}
                myPlayerId={playerProfile?.id ?? null}
                unseen={!!item.private && (Number(item.id) || 0) > seenWatermark}
                myReactions={item.myReactions ?? []}
                // Reactions are a pg-season surface (the legacy Firestore
                // path has no toggle behind it) — undefined here keeps the
                // chip row unmounted rather than rendering dead buttons.
                onToggleReaction={isPg() && item.type !== 'galaxy_post' ? handleToggleReaction : undefined}
                onReport={isPg() ? (target) => { setReportTarget(target); setReportReason(''); } : undefined}
              />
            ))}

            {/* Empty State */}
            {displayItems.length === 0 && (
              <View style={styles.emptyState}>
                <Text style={styles.emptyIcon}>📡</Text>
                <Text style={styles.emptyTitle}>No messages available</Text>
                <Text style={styles.emptyText}>
                  Check back for updates on the next available season to start
                </Text>
              </View>
            )}
          </>
        )}
      </ScrollView>

      {/* Report an announcement — same moderation queue as corp chat. */}
      <ReportPostSheet
        target={reportTarget}
        reason={reportReason}
        onChangeReason={setReportReason}
        reporting={reporting}
        onSubmit={submitReport}
        onClose={() => setReportTarget(null)}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: withAlpha(COLORS.BACKGROUND, 0.7),
  },
  filter: { marginHorizontal: SPACING.LG, marginTop: SPACING.XS, marginBottom: SPACING.SM },
  feedList: {
    flex: 1,
  },
  feedContent: {
    paddingHorizontal: SPACING.LG,
    paddingBottom: SPACING.XL,
  },
  emptyState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.XXL,
    marginTop: 60,
  },
  emptyIcon: {
    fontSize: 64,
    marginBottom: SPACING.LG,
  },
  emptyTitle: {
    ...TEXT.PAGE_TITLE,
    fontSize: 20,
    marginBottom: SPACING.SM,
    textAlign: 'center',
  },
  emptyText: {
    ...TEXT.ROW_DETAIL,
    fontSize: 16,
    textAlign: 'center',
    lineHeight: 24,
  },
});
