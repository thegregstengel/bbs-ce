/**
 * Comms → Hails (comms-hub v0.3 §2): direct text chat. A list of the
 * captains you have talked to, tap one to continue; Hail opens a search of
 * captains in the galaxy (handle prefix, handle + insignia only). Text only:
 * name, body, timestamp. Block from the thread header — silent, both ways.
 * The server owns every rule; a refusal shows its own sentence.
 *
 * 3.0 E5: thread rows are THE Row; "Hail a captain" is a BoundedModalCard
 * (anchored top so the keyboard never covers it); issue 496's debounce + length
 * cap on the search are preserved as-is.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TextInput, TouchableOpacity, FlatList, ActivityIndicator,
} from 'react-native';
import { CAPTAIN_SEARCH_MAX_LENGTH } from '@bbs/domain';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { subscribeLiveEvents } from '../../../services/live';
import { bumpCommsUnread, refreshCommsUnread } from '../../../services/commsBadge';
import {
  hailsBlock, hailsList, hailsMarkRead, hailsReport, hailsSearch, hailsSend, hailsStart, hailsThread, refreshBlocks,
  type HailMessage, type HailThread,
} from '../../../services/hails';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT, withAlpha } from '../../theme';
import { BoundedModalCard, EmptyState, Row } from '../ui';

const HAIL_MESSAGE_LIVE_EVENT = 'HailMessagePosted';
const HAIL_MESSAGE_HIDDEN_LIVE_EVENT = 'HailMessageHidden';
const SEARCH_DEBOUNCE_MS = 250;

function relativeTime(iso: unknown): string {
  const d = typeof iso === 'string' ? new Date(iso) : null;
  if (!d || isNaN(d.getTime())) return '';
  const s = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export const HailsChannel: React.FC<{ visible: boolean; galaxyId: string | null }> = ({ visible, galaxyId }) => {
  const { playerProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const myPlayerId = playerProfile?.playerId ?? null;

  const [threads, setThreads] = useState<HailThread[]>([]);
  const [rules, setRules] = useState<{ enabled: boolean; minLevel: number; maxLength: number; silencedUntil: string | null }>({ enabled: true, minLevel: 5, maxLength: 280, silencedUntil: null });
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<{ hailId: number; other: HailThread['other'] } | null>(null);
  const [messages, setMessages] = useState<HailMessage[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Array<{ playerId: string; handle: string; decoratedHandle: string }>>([]);
  const openRef = useRef(open);
  openRef.current = open;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const loadThreads = useCallback(async () => {
    const res = await hailsList();
    if (res?.ok) {
      setThreads(res.data.threads ?? []);
      setRules({ enabled: res.data.enabled !== false, minLevel: res.data.minLevel ?? 5, maxLength: res.data.maxLength ?? 280, silencedUntil: res.data.silencedUntil ?? null });
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (visible) void loadThreads();
  }, [visible, loadThreads, galaxyId]);

  const openThread = useCallback(async (hailId: number, other: HailThread['other']) => {
    setOpen({ hailId, other });
    setMessages([]);
    setCursor(null);
    const res = await hailsThread({ hailId });
    if (!res?.ok) {
      toast.error('Hail', res?.message ?? 'Could not open the hail');
      setOpen(null);
      return;
    }
    setMessages(res.data.messages ?? []);
    setCursor(res.data.nextBefore ?? null);
    if (res.data.other) setOpen({ hailId, other: res.data.other });
    const newest = Number(res.data.messages?.[0]?.id) || 0;
    setThreads(prev => prev.map(t => (t.hailId === hailId ? { ...t, unread: 0 } : t)));
    // Marker first, THEN the badge re-read — the other order raced and could
    // republish the pre-read count with nothing left to clear it.
    await hailsMarkRead({ hailId, lastSeenId: newest });
    void refreshCommsUnread();
  }, [toast]);

  const loadOlder = useCallback(async () => {
    if (!open || cursor === null || loadingOlder) return;
    setLoadingOlder(true);
    const res = await hailsThread({ hailId: open.hailId, before: cursor });
    if (res?.ok) {
      setMessages(prev => {
        const seen = new Set(prev.map(m => m.id));
        return [...prev, ...((res.data.messages ?? []) as HailMessage[]).filter(m => !seen.has(m.id))];
      });
      setCursor(res.data.nextBefore ?? null);
    }
    setLoadingOlder(false);
  }, [open, cursor, loadingOlder]);

  // Live: a hail addressed to me. Open thread → append + read; otherwise badge + bump the list.
  useEffect(() => {
    return subscribeLiveEvents((event) => {
      if (event.eventType === HAIL_MESSAGE_HIDDEN_LIVE_EVENT) {
        const gone = Number((event.payload ?? {}).messageId);
        setMessages(prev => prev.filter(x => x.id !== gone));
        return;
      }
      if (event.eventType !== HAIL_MESSAGE_LIVE_EVENT) return;
      const m = event.payload as HailMessage;
      if (!m?.hailId) return;
      const mine = m.authorPlayerId === myPlayerId;
      const cur = openRef.current;
      if (cur && cur.hailId === m.hailId) {
        setMessages(prev => (prev.some(x => x.id === m.id) ? prev : [m, ...prev]));
        if (visibleRef.current && !mine) void hailsMarkRead({ hailId: m.hailId, lastSeenId: m.id }).then(() => refreshCommsUnread());
      } else if (!mine) {
        bumpCommsUnread('hails');
      }
      setThreads(prev => {
        const existing = prev.find(t => t.hailId === m.hailId);
        const unreadDelta = mine || (cur && cur.hailId === m.hailId && visibleRef.current) ? 0 : 1;
        if (!existing) {
          void loadThreads();
          return prev;
        }
        const next = { ...existing, preview: m.body, lastMessageAt: m.at, unread: existing.unread + unreadDelta };
        return [next, ...prev.filter(t => t.hailId !== m.hailId)];
      });
    });
  }, [myPlayerId, loadThreads]);

  const send = async () => {
    const text = input.trim();
    if (!open || !text || sending) return;
    setSending(true);
    try {
      const res = await hailsSend({ hailId: open.hailId, body: text });
      if (res?.ok) {
        setInput('');
        const m = res.data as HailMessage;
        setMessages(prev => (prev.some(x => x.id === m.id) ? prev : [m, ...prev]));
        setThreads(prev => {
          const t = prev.find(x => x.hailId === open.hailId);
          return t ? [{ ...t, preview: m.body, lastMessageAt: m.at }, ...prev.filter(x => x.hailId !== open.hailId)] : prev;
        });
      } else if (res?.code === 'CHAT_RATE_LIMITED') {
        const secs = Number(res?.details?.retryAfterSeconds) || 0;
        toast.warning('Slow down', secs > 0 ? `Try again in ${secs}s.` : res?.message || 'Try again in a moment.');
      } else {
        toast.error('Not sent', res?.message ?? 'Could not send the hail.');
      }
    } finally {
      setSending(false);
    }
  };

  // #496: one search per pause, not per keystroke — debounced, input capped
  // at the server's bound, and a slower older reply never overwrites a newer
  // query's results (sequence check).
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  useEffect(() => () => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
  }, []);
  const runSearch = (raw: string) => {
    const q = raw.slice(0, CAPTAIN_SEARCH_MAX_LENGTH);
    setQuery(q);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    const seq = ++searchSeqRef.current;
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setResults([]);
      return;
    }
    searchTimerRef.current = setTimeout(async () => {
      const res = await hailsSearch({ q: trimmed });
      if (seq === searchSeqRef.current && res?.ok) setResults(res.data.results ?? []);
    }, SEARCH_DEBOUNCE_MS);
  };

  const hail = async (target: { playerId: string; handle: string; decoratedHandle: string }) => {
    const res = await hailsStart({ playerId: target.playerId });
    if (!res?.ok) {
      toast.error('Hail', res?.message ?? 'Could not open a hail');
      return;
    }
    setSearching(false);
    runSearch('');
    await openThread(res.data.hailId, { playerId: target.playerId, handle: target.handle, epithet: null, decoratedHandle: target.decoratedHandle });
    if (res.data.created) void loadThreads();
  };

  const report = (m: HailMessage) => {
    confirm({
      title: 'Report hail',
      message: `Report ${m.decoratedHandle}'s message to the moderators?\n\n"${m.body.slice(0, 120)}"`,
      confirmText: 'Report',
      onConfirm: async () => {
        const res = await hailsReport({ messageId: m.id, reason: `Reported from a hail: "${m.body.slice(0, 200)}"` });
        if (res?.ok) toast.success('Report Filed', res.message || 'A moderator will review it.');
        else toast.error('Report Failed', res?.message || 'Could not file the report.');
      },
    });
  };

  const block = () => {
    if (!open) return;
    const other = open.other;
    confirm({
      title: 'Block captain',
      message: `Block ${other.handle}? You will stop seeing their hails and Galaxy posts, and neither of you can hail the other. They are not told.`,
      confirmText: 'Block',
      onConfirm: async () => {
        const res = await hailsBlock({ playerId: other.playerId });
        if (res?.ok) {
          toast.success('Blocked', res.message);
          setOpen(null);
          setThreads(prev => prev.filter(t => t.other.playerId !== other.playerId));
          void refreshBlocks();
          void refreshCommsUnread();
        } else toast.error('Block failed', res?.message ?? 'Could not block.');
      },
    });
  };

  const empty = useMemo(() => {
    if (!rules.enabled) return 'Hails are closed this season.';
    return 'No hails yet. Tap Hail to find a captain.';
  }, [rules.enabled]);

  const closeSearch = () => { setSearching(false); runSearch(''); };

  // ---- thread view ----
  if (open) {
    const composerDisabled = !input.trim() || sending || !rules.enabled || !!rules.silencedUntil;
    return (
      <View style={styles.container}>
        <View style={styles.header}>
          <TouchableOpacity onPress={() => setOpen(null)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Back to hails">
            <Text style={styles.back}>‹ Hails</Text>
          </TouchableOpacity>
          <Text style={styles.title} numberOfLines={1}>{open.other.decoratedHandle}</Text>
          <TouchableOpacity onPress={block} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Block captain">
            <Text style={styles.blockBtn}>Block</Text>
          </TouchableOpacity>
        </View>
        <FlatList
          style={styles.list}
          data={messages}
          inverted
          keyExtractor={(m) => String(m.id)}
          renderItem={({ item: m }) => {
            const mine = m.authorPlayerId === myPlayerId;
            return (
              <TouchableOpacity activeOpacity={0.85} onLongPress={mine ? undefined : () => report(m)} delayLongPress={400} accessibilityHint={mine ? undefined : 'Long press to report'}>
                <View style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleTheirs]}>
                  <View style={styles.bubbleHeader}>
                    <Text style={[styles.author, mine && styles.authorMine]} numberOfLines={1}>{mine ? 'You' : m.decoratedHandle}</Text>
                    <Text style={styles.time}>{relativeTime(m.at)}</Text>
                  </View>
                  <Text style={styles.body}>{m.body}</Text>
                </View>
              </TouchableOpacity>
            );
          }}
          onEndReached={() => void loadOlder()}
          onEndReachedThreshold={0.4}
          keyboardShouldPersistTaps="handled"
          ListFooterComponent={loadingOlder ? <ActivityIndicator size="small" color={COLORS.TEAL} style={{ marginVertical: SPACING.MD }} /> : null}
          ListEmptyComponent={<Text style={styles.empty}>Open the channel — say something.</Text>}
        />
        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            value={input}
            onChangeText={setInput}
            placeholder={!rules.enabled ? 'Hails are closed this season' : rules.silencedUntil ? `Silenced until ${new Date(rules.silencedUntil).toLocaleString()}` : `Hail ${open.other.handle}…`}
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            maxLength={rules.maxLength}
            multiline
            editable={!sending && rules.enabled && !rules.silencedUntil}
            accessibilityLabel="Hail message"
          />
          <TouchableOpacity
            style={[styles.sendBtn, composerDisabled && styles.sendBtnDisabled]}
            onPress={send}
            disabled={composerDisabled}
            accessibilityRole="button"
            accessibilityLabel="Send hail"
          >
            {sending ? <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} /> : <Text style={styles.sendBtnText}>Send</Text>}
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // ---- conversation list ----
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>📻 Hails</Text>
        {rules.enabled && (
          <TouchableOpacity style={styles.hailBtn} onPress={() => setSearching(true)} accessibilityRole="button" accessibilityLabel="Hail a captain">
            <Text style={styles.hailBtnText}>+ Hail</Text>
          </TouchableOpacity>
        )}
      </View>
      {loading ? (
        <ActivityIndicator size="small" color={COLORS.TEAL} style={{ marginTop: SPACING.XL }} />
      ) : (
        <FlatList
          style={styles.list}
          data={threads}
          keyExtractor={(t) => String(t.hailId)}
          renderItem={({ item: t }) => (
            <Row
              title={t.other.decoratedHandle}
              detail={t.preview ?? '—'}
              pill={t.unread > 0 ? (t.unread > 99 ? '99+' : String(t.unread)) : undefined}
              pillTone="teal"
              emoji={t.unread > 0 ? undefined : '📻'}
              value={<Text style={styles.time}>{relativeTime(t.lastMessageAt)}</Text>}
              muted={t.unread === 0}
              onPress={() => void openThread(t.hailId, t.other)}
              style={styles.threadRow}
              testID={`hail-thread-${t.hailId}`}
            />
          )}
          ListEmptyComponent={<EmptyState text={empty} />}
        />
      )}

      {/* Top-anchored on purpose: a bottom sheet sits under the keyboard on
          Android (edge-to-edge, no window resize) and RN's Modal ignores
          KeyboardAvoidingView there. At the top, the keyboard never reaches it. */}
      <BoundedModalCard
        visible={searching}
        onClose={closeSearch}
        title="Hail a captain"
        closeLabel="Cancel"
        anchor="top"
        cardStyle={styles.modalCard}
        header={
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={runSearch}
            maxLength={CAPTAIN_SEARCH_MAX_LENGTH}
            placeholder="Captain's name (in this galaxy)…"
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            autoFocus
            autoCapitalize="none"
            accessibilityLabel="Search captains"
          />
        }
        footer={
          <TouchableOpacity style={styles.cancel} onPress={closeSearch} accessibilityRole="button" accessibilityLabel="Cancel">
            <Text style={styles.cancelText}>Cancel</Text>
          </TouchableOpacity>
        }
      >
        {results.map((r) => (
          <Row key={r.playerId} emoji="🚀" title={r.decoratedHandle} action={{ label: 'Hail ›', onPress: () => void hail(r) }} />
        ))}
        {results.length === 0 && query.trim().length >= 2 ? <EmptyState text="No captain by that name here." /> : null}
      </BoundedModalCard>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: SPACING.MD },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  back: { color: COLORS.TEAL, fontSize: 14, fontWeight: '600' },
  title: { ...TEXT.PANEL_TITLE, flex: 1 },
  blockBtn: { color: COLORS.RED, fontSize: 12, fontWeight: '600' },
  hailBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: SPACING.MD, paddingVertical: 6 },
  hailBtnText: { ...TEXT.BUTTON, fontSize: 13 },
  list: { flex: 1 },
  threadRow: {
    ...SURFACE.panel,
    paddingVertical: 10,
    marginBottom: 6,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.TEAL,
  },
  bubble: { borderRadius: RADIUS.SM, padding: 10, marginBottom: 6, borderLeftWidth: 3, maxWidth: '88%' },
  bubbleTheirs: { alignSelf: 'flex-start', backgroundColor: withAlpha(COLORS.SURFACE_DEEP, 0.7), borderLeftColor: COLORS.BORDER },
  bubbleMine: { alignSelf: 'flex-end', backgroundColor: withAlpha(COLORS.TEAL, 0.08), borderLeftColor: COLORS.TEAL },
  bubbleHeader: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginBottom: 2 },
  author: { ...TEXT.DIM, fontSize: 12, fontWeight: '700', flexShrink: 1 },
  authorMine: { color: COLORS.TEAL },
  time: { ...TEXT.DIM, color: COLORS.TEXT_PLACEHOLDER, marginLeft: SPACING.SM },
  body: { ...TEXT.BODY, fontSize: 14 },
  empty: { ...TEXT.ROW_DETAIL, fontSize: 13, textAlign: 'center', paddingVertical: SPACING.XL },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: SPACING.SM, paddingTop: 6, paddingBottom: SPACING.SM },
  input: { flex: 1, backgroundColor: COLORS.SURFACE_DEEP, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER, color: COLORS.TEXT_PRIMARY, paddingHorizontal: SPACING.MD, paddingVertical: SPACING.SM, fontSize: 14, maxHeight: 100 },
  sendBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: SPACING.LG, paddingVertical: 10, minHeight: 40, justifyContent: 'center' },
  sendBtnDisabled: { opacity: 0.4 },
  sendBtnText: { ...TEXT.BUTTON },
  modalCard: { ...SURFACE.modal, borderLeftWidth: 3, borderLeftColor: COLORS.TEAL },
  searchInput: {
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.MD,
    borderWidth: 1,
    borderColor: COLORS.TEAL,
    color: COLORS.TEXT_PRIMARY,
    paddingHorizontal: 14,
    paddingVertical: SPACING.MD,
    fontSize: 17,
    minHeight: 50,
    marginBottom: SPACING.SM,
  },
  cancel: { alignSelf: 'center', marginTop: SPACING.MD, paddingVertical: SPACING.SM, paddingHorizontal: SPACING.LG },
  cancelText: { ...TEXT.ROW_DETAIL, fontSize: 14 },
});
