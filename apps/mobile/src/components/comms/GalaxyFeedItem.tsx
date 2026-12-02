import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Platform, Linking } from 'react-native';
import { FEED_REACTION_CHIPS } from '../../../services/eventDescriptions';
import { storeUrl } from '../../constants/stores';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT, withAlpha, type AccentKey } from '../../theme';

/**
 * GalaxyFeedItem (3.0 E5, registry key `comms.feed`) — ONE row style for the
 * Galaxy timeline. The 3px accent has ONE width and its colour MEANS the row:
 * gold = pinned notice · purple = a captain's post · teal = mentions you ·
 * red = combat / danger · dim = the game talking. Severity used to pick the
 * width (4/3/2/1px); meaning picks the colour now, and nothing else moves.
 *
 * Behaviour is the FeedScreen's FeedItem verbatim: mentions highlighted,
 * "@ you" chip, Update Now on a version row, report + byline on posts, and
 * the reaction chips (server-authoritative toggle).
 */
export interface GalaxyFeedItemData {
  id: string;
  category: string;
  region?: string;
  message: string;
  timestamp: any;
  severity: 'minor' | 'standard' | 'major' | 'critical';
  title?: string;
  type?: string;
  metadata?: any;
  pinned?: boolean;
  reactions?: Record<string, number>;
  /** The viewer's own reaction keys — several may be held at once. */
  myReactions?: string[];
  author?: { playerId: string; displayName: string };
  /** Galaxy posts: the server id (the item id is prefixed). */
  postId?: number;
  /** Galaxy posts: the @names to highlight, and whether one of them is me (v0.3 §1.2). */
  mentions?: string[];
  mentionsMe?: boolean;
}

export type ReportTarget = { id: string; type?: string; postId?: number; author?: { playerId: string; displayName: string }; message: string };

export interface GalaxyFeedItemProps {
  item: GalaxyFeedItemData;
  myReactions?: string[];
  onToggleReaction?: (feedId: string, reactionType: string) => void;
  /** Player announcements only — opens the report sheet for this post. */
  onReport?: (item: ReportTarget) => void;
  /** My own player id: you cannot report yourself, so the button hides. */
  myPlayerId?: string | null;
  /** A dispatch of mine I had not seen when this channel opened. */
  unseen?: boolean;
}

/** The five reactions — one copy, guardrail-tested against @bbs/domain. */
const REACTION_TYPES = FEED_REACTION_CHIPS;

const CATEGORY_ICONS: Record<string, string> = {
  combat: '⚔️',
  economy: '💰',
  mission: '📋',
  planet: '🌍',
  season: '🏆',
  system: '⚙️',
  admin: '🔧',
  player: '📣',
};

/** Category → accent meaning for the small badge (the bar colour is the row's meaning). */
const CATEGORY_ACCENT: Record<string, AccentKey> = {
  combat: 'danger',
  economy: 'economy',
  mission: 'federation',
  planet: 'economy',
  season: 'attention',
  admin: 'attention',
  player: 'legend',
};

/** Split a body into plain and `@Name` segments for the named mentions (longest names first). */
export function splitMentions(body: string, names: string[]): Array<{ text: string; mention: boolean }> {
  const sorted = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  const out: Array<{ text: string; mention: boolean }> = [];
  let i = 0;
  while (i < body.length) {
    const at = body.indexOf('@', i);
    if (at === -1) break;
    const hit = sorted.find((n) => body.slice(at + 1, at + 1 + n.length).toLowerCase() === n.toLowerCase());
    if (!hit) { i = at + 1; continue; }
    if (at > i) out.push({ text: body.slice(i, at), mention: false });
    out.push({ text: body.slice(at, at + 1 + hit.length), mention: true });
    i = at + 1 + hit.length;
  }
  const tail = body.slice(out.length === 0 ? 0 : i);
  if (tail) out.push({ text: tail, mention: false });
  return out;
}

export function formatFeedTimestamp(timestamp: any): string {
  try {
    let date: Date;
    if (timestamp?.toDate) {
      // Firestore timestamp
      date = timestamp.toDate();
    } else if (timestamp?.seconds) {
      // Firestore timestamp object
      date = new Date(timestamp.seconds * 1000);
    } else if (timestamp?._seconds) {
      // Serialized Firestore timestamp object (with underscores)
      date = new Date(timestamp._seconds * 1000);
    } else {
      // Regular date string or Date object
      date = new Date(timestamp);
    }

    // Check if date is valid
    if (isNaN(date.getTime())) {
      console.error('Invalid timestamp:', timestamp);
      return 'unknown';
    }

    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;

    return date.toLocaleDateString();
  } catch (error) {
    console.error('Error formatting timestamp:', error, timestamp);
    return 'unknown';
  }
}

/** The row's meaning → its ONE accent colour. */
function rowAccent(item: GalaxyFeedItemData, isPost: boolean, category: string): string | null {
  if (item.pinned) return ACCENT.attention;
  if (item.mentionsMe) return ACCENT.info;
  if (isPost) return ACCENT.legend;
  if (category === 'combat' || item.severity === 'critical') return ACCENT.danger;
  return null; // the game talking — dim bar
}

export const GalaxyFeedItem: React.FC<GalaxyFeedItemProps> = ({ item, myReactions = [], onToggleReaction, onReport, myPlayerId, unseen }) => {
  const resolvedCategory = item.category || item.type?.split('_')[0] || 'system';
  const isPlayerAnnouncement = item.type === 'player_announcement';
  // Galaxy posts (v0.3 §3) wear the same purple accent + byline.
  const isPost = isPlayerAnnouncement || item.type === 'galaxy_post';
  const mentionNames: string[] = Array.isArray(item.mentions) ? item.mentions : [];
  const accent = rowAccent(item, isPost, resolvedCategory);
  const badgeAccent = CATEGORY_ACCENT[resolvedCategory];
  const badgeColour = badgeAccent ? ACCENT[badgeAccent] : COLORS.TEXT_SECONDARY;

  return (
    <View style={[
      styles.item,
      accent ? { borderLeftColor: accent } : styles.itemDim,
      item.pinned && styles.itemPinned,
    ]}>
      {item.pinned && <Text style={styles.pinnedLabel}>📌 PINNED</Text>}
      <View style={styles.header}>
        <View style={styles.categoryContainer}>
          <Text style={styles.categoryIcon}>{CATEGORY_ICONS[resolvedCategory] || '📡'}</Text>
          <View style={[styles.categoryBadge, { backgroundColor: withAlpha(badgeColour, 0.12), borderColor: badgeColour }]}>
            <Text style={[styles.categoryText, { color: badgeColour }]}>{resolvedCategory}</Text>
          </View>
        </View>
        <View style={styles.metaContainer}>
          <Text style={styles.regionText}>{item.region || 'Galaxy-wide'}</Text>
          <View style={styles.timeRow}>
            <Text style={styles.timestampText}>{formatFeedTimestamp(item.timestamp)}</Text>
            {unseen && <View style={styles.unseenDot} accessibilityLabel="new" />}
          </View>
        </View>
      </View>
      <Text style={styles.messageText}>
        {mentionNames.length === 0
          ? item.message
          : splitMentions(String(item.message ?? ''), mentionNames).map((seg, i) =>
              seg.mention ? <Text key={i} style={styles.mentionText}>{seg.text}</Text> : <Text key={i}>{seg.text}</Text>,
            )}
      </Text>
      {item.mentionsMe && <Text style={styles.mentionChip}>@ you</Text>}
      {item.type === 'version_update' && (
        <TouchableOpacity
          style={styles.updateButton}
          accessibilityRole="button"
          accessibilityLabel="Update Now"
          onPress={() => {
            if (Platform.OS === 'web' && typeof window !== 'undefined') {
              window.location.reload();
            } else {
              Linking.openURL(storeUrl()).catch(() => {});
            }
          }}
        >
          <Text style={styles.updateButtonText}>⬆ Update Now</Text>
        </TouchableOpacity>
      )}
      {isPost && (item.author?.displayName || onReport) && (
        <View style={styles.postFooter}>
          {isPost && onReport && item.author?.playerId !== myPlayerId && (
            <TouchableOpacity
              style={styles.reportButton}
              onPress={() => onReport({ id: item.id, type: item.type, postId: item.postId, author: item.author, message: item.message })}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Report post"
            >
              <Text style={styles.reportButtonText}>⚑ Report</Text>
            </TouchableOpacity>
          )}
          {item.author?.displayName ? (
            <Text style={styles.postAuthor}>— {item.author.displayName}</Text>
          ) : (
            <View />
          )}
        </View>
      )}
      {onToggleReaction && (
        <View style={styles.reactionsRow}>
          {REACTION_TYPES.map(({ key, emoji }) => {
            const count = item.reactions?.[key] || 0;
            const isActive = myReactions.includes(key);
            return (
              <TouchableOpacity
                key={key}
                style={[styles.reactionChip, isActive && styles.reactionChipActive]}
                onPress={() => onToggleReaction(item.id, key)}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityState={{ selected: isActive }}
              >
                <Text style={styles.reactionEmoji}>{emoji}</Text>
                {count > 0 && (
                  <Text style={[styles.reactionCount, isActive && styles.reactionCountActive]}>
                    {count}
                  </Text>
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  item: {
    ...SURFACE.panel,
    marginBottom: SPACING.MD,
    borderLeftWidth: 3,
  },
  itemDim: { borderLeftColor: COLORS.BORDER },
  itemPinned: { backgroundColor: withAlpha(COLORS.GOLD, 0.06) },
  pinnedLabel: { ...TEXT.PILL, fontSize: 11, marginBottom: 4 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: SPACING.SM,
  },
  categoryContainer: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM },
  categoryIcon: { fontSize: 16 },
  categoryBadge: {
    paddingHorizontal: SPACING.SM,
    paddingVertical: 3,
    borderRadius: RADIUS.PILL,
    borderWidth: 1,
  },
  categoryText: { fontSize: 11, fontWeight: '600', textTransform: 'capitalize' },
  metaContainer: { alignItems: 'flex-end' },
  timeRow: { flexDirection: 'row', alignItems: 'center' },
  regionText: { ...TEXT.DIM, color: COLORS.TEAL, fontWeight: '500', marginBottom: 2 },
  timestampText: { ...TEXT.DIM, color: COLORS.TEXT_TERTIARY },
  messageText: { ...TEXT.BODY, fontSize: 14, lineHeight: 20 },
  mentionText: { color: COLORS.TEAL, fontWeight: '600' },
  mentionChip: {
    alignSelf: 'flex-start',
    color: COLORS.TEXT_ON_PRIMARY,
    backgroundColor: COLORS.TEAL,
    fontSize: 10,
    fontWeight: '700',
    borderRadius: RADIUS.SM,
    paddingHorizontal: 6,
    paddingVertical: 1,
    marginTop: 4,
    overflow: 'hidden',
  },
  updateButton: {
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingVertical: SPACING.SM,
    paddingHorizontal: SPACING.LG,
    alignSelf: 'flex-start',
    marginTop: SPACING.SM,
  },
  updateButtonText: { ...TEXT.BUTTON, fontSize: 13 },
  postFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  postAuthor: { ...TEXT.ROW_DETAIL, color: COLORS.PURPLE, fontStyle: 'italic', marginTop: 6, textAlign: 'right' },
  reportButton: {
    paddingVertical: 4,
    paddingHorizontal: SPACING.SM,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: withAlpha(COLORS.RED, 0.35),
    marginTop: 6,
  },
  reportButtonText: { color: COLORS.RED, fontSize: 11, fontWeight: '600' },
  reactionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  reactionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.PILL,
    paddingHorizontal: SPACING.SM,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    gap: 4,
  },
  reactionChipActive: {
    backgroundColor: withAlpha(COLORS.TEAL, 0.12),
    borderColor: withAlpha(COLORS.TEAL, 0.4),
  },
  reactionEmoji: { fontSize: 14 },
  reactionCount: { ...TEXT.DIM, fontSize: 12, fontWeight: '600' },
  reactionCountActive: { color: COLORS.TEAL },
  unseenDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: COLORS.RED,
    marginLeft: 6,
  },
});
