/**
 * Comms → Corp (comms-hub v0.3 §1.1, leg 3): corp chat as a real channel.
 * Inverted list pinned to the newest message, keyboard-aware composer,
 * pull-up to load older, MOTD pinned, "N of M online" with an online dot per
 * byline, insignia bylines, relative timestamps, and roster/notice changes
 * as short inline lines. Every rule the composer enforces comes from the
 * server (chatRules); a refused post shows the server's own sentence, and a
 * rate refusal shows the seconds until the next one would pass.
 *
 * 3.0 E6a (#512): this is the CHAT sub-tab of Comms › Corp. The header,
 * presence polling and the Chat · Members · Assets · Manage strip live in
 * `CorpSurface`; this component mounts only while Chat is up, so its
 * read-mark/refresh effects run only when the chat is actually on screen.
 * The pinned notice is THE StatusBanner (info).
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  AppState, View, Text, StyleSheet, TextInput, TouchableOpacity, FlatList, ActivityIndicator, } from 'react-native';
import { useCorporation, type CorpMessage, type CorpSystemLine } from '../../contexts/CorporationContext';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { corpsPostMessage, corpsReportMessage, corpsSetNotice } from '../../../services/actions';
import { markCommsRead, onCommsUnread } from '../../../services/commsBadge';
import { COLORS, RADIUS, SPACING, TEXT, withAlpha } from '../../theme';
import { StatusBanner } from '../ui';

type Row = { kind: 'message'; m: CorpMessage; at: number } | { kind: 'system'; s: CorpSystemLine; at: number };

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

export const CorpChannel: React.FC<{ visible: boolean }> = ({ visible }) => {
  const {
    messages, messagesCursor, messagesLoadingOlder, loadOlderMessages, refreshMessages,
    chatRules, presence, systemLines, corporation, playerRole,
  } = useCorporation();
  const { playerProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [noticeMode, setNoticeMode] = useState(false);

  const myPlayerId = playerProfile?.playerId;
  const canSetNotice = playerRole === 'Leader' || playerRole === 'Officer';
  const online = new Set(presence?.onlinePlayerIds ?? []);

  // On screen: the newest row is read.
  const newestId = Number(messages[0]?.id) || 0;
  useEffect(() => {
    if (visible) void markCommsRead('corp', newestId);
  }, [visible, newestId]);
  // Re-pull on arrival and on returning to the foreground: rows the live
  // stream missed would otherwise stay unseen here AND unread on the server.
  useEffect(() => {
    if (!visible) return;
    void refreshMessages();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void refreshMessages();
    });
    return () => sub.remove();
  }, [visible, refreshMessages]);
  // A server refresh that lands after the mark can republish a stale count
  // while newestId stays put — re-mark instead of leaving the dot up.
  const [corpUnread, setCorpUnread] = useState(0);
  useEffect(() => onCommsUnread((u) => setCorpUnread(u.corp)), []);
  useEffect(() => {
    if (visible && corpUnread > 0) void markCommsRead('corp', newestId);
  }, [visible, corpUnread, newestId]);
  // Newest first (the list is inverted), system lines interleaved by time.
  const rows = useMemo<Row[]>(() => {
    const ms: Row[] = messages.map((m) => ({ kind: 'message', m, at: new Date(m.createdAt).getTime() || 0 }));
    const ss: Row[] = systemLines.map((s) => ({ kind: 'system', s, at: new Date(s.at).getTime() || 0 }));
    return [...ms, ...ss].sort((a, b) => b.at - a.at);
  }, [messages, systemLines]);

  const reportMessage = (m: CorpMessage) => {
    confirm({
      title: 'Report Message',
      message: `Report ${m.authorName}'s message to the moderators?\n\n"${m.text.slice(0, 120)}"`,
      confirmText: 'Report',
      onConfirm: async () => {
        const res = await corpsReportMessage({ messageId: m.id, reason: `Reported from corp chat: "${m.text.slice(0, 200)}"` });
        if (res?.ok) toast.success('Report Filed', res.message || 'A moderator will review it.');
        else toast.error('Report Failed', res?.message || 'Could not file the report.');
      },
    });
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && !noticeMode) || sending) return;
    setSending(true);
    try {
      if (noticeMode) {
        const res = await corpsSetNotice({ notice: text });
        if (res?.ok) {
          setInput('');
          setNoticeMode(false);
          toast.success('Notice Updated', text ? 'The corp notice is posted.' : 'The corp notice was cleared.');
        } else toast.error('Notice Failed', res?.message || 'Could not update the notice.');
        return;
      }
      const res = await corpsPostMessage({ message: text });
      if (res?.ok) {
        setInput('');
      } else if (res?.code === 'CHAT_RATE_LIMITED') {
        const secs = Number(res?.details?.retryAfterSeconds) || 0;
        toast.warning('Slow down', secs > 0 ? `Try again in ${secs}s.` : res?.message || 'Try again in a moment.');
      } else {
        toast.error('Not Sent', res?.message || 'Could not send the message.');
      }
    } finally {
      setSending(false);
    }
  };

  const renderRow = ({ item }: { item: Row }) => {
    if (item.kind === 'system') {
      return (
        <View style={styles.systemRow}>
          <Text style={styles.systemText}>{item.s.text}</Text>
          <Text style={styles.systemTime}>{relativeTime(item.s.at)}</Text>
        </View>
      );
    }
    const m = item.m;
    const isMine = !!myPlayerId && m.authorId === myPlayerId;
    return (
      <TouchableOpacity activeOpacity={0.85} onLongPress={isMine ? undefined : () => reportMessage(m)} delayLongPress={400} accessibilityHint={isMine ? undefined : 'Long press to report'}>
        <View style={[styles.messageRow, isMine && styles.messageRowMine]}>
          <View style={styles.messageHeader}>
            {online.has(m.authorId) && <View style={styles.onlineDot} accessibilityLabel="online" />}
            <Text style={[styles.author, isMine && styles.authorMine]} numberOfLines={1}>
              {m.decoratedHandle ?? m.authorName}
            </Text>
            <Text style={styles.time}>{relativeTime(m.createdAt)}</Text>
          </View>
          <Text style={styles.messageText}>{m.text}</Text>
        </View>
      </TouchableOpacity>
    );
  };

  const composerDisabled = (!input.trim() && !noticeMode) || sending || !chatRules.enabled || !!chatRules.silencedUntil;

  return (
    <View style={styles.container}>
      {corporation?.notices?.text ? (
        <StatusBanner
          accent="info"
          emoji="📌"
          title="Corp notice"
          detail={corporation.notices.text}
          style={styles.notice}
          action={canSetNotice ? { label: noticeMode ? 'Cancel' : 'Edit', onPress: () => { setNoticeMode(!noticeMode); setInput(noticeMode ? '' : corporation?.notices?.text || ''); } } : undefined}
        />
      ) : canSetNotice ? (
        <TouchableOpacity onPress={() => { setNoticeMode(!noticeMode); setInput(''); }} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} style={styles.noticeToggleWrap} accessibilityRole="button" accessibilityLabel={noticeMode ? 'Cancel notice' : 'Post a notice'}>
          <Text style={styles.noticeToggle}>{noticeMode ? '✕ Cancel' : '📌 Post a notice'}</Text>
        </TouchableOpacity>
      ) : null}

      <FlatList
        style={styles.list}
        contentContainerStyle={styles.listContent}
        data={rows}
        inverted
        keyExtractor={(r) => (r.kind === 'message' ? `m-${r.m.id}` : `s-${r.s.id}`)}
        renderItem={renderRow}
        onEndReached={() => loadOlderMessages()}
        onEndReachedThreshold={0.4}
        keyboardShouldPersistTaps="handled"
        ListFooterComponent={
          messagesLoadingOlder ? (
            <ActivityIndicator size="small" color={COLORS.TEAL} style={{ marginVertical: SPACING.MD }} />
          ) : messagesCursor === null && messages.length > 0 ? (
            <Text style={styles.beginning}>— the beginning of the channel —</Text>
          ) : null
        }
        ListEmptyComponent={<Text style={styles.emptyText}>No messages yet. Say hello to your corpmates.</Text>}
      />

      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder={
            !chatRules.enabled
              ? 'Corp chat is switched off this season'
              : chatRules.silencedUntil
                ? `Silenced until ${new Date(chatRules.silencedUntil).toLocaleString()}`
                : noticeMode
                  ? 'Corp notice (empty clears)…'
                  : 'Message your corp…'
          }
          placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
          maxLength={chatRules.maxLength}
          multiline
          editable={!sending && chatRules.enabled && !chatRules.silencedUntil}
          accessibilityLabel={noticeMode ? 'Corp notice' : 'Corp message'}
        />
        <TouchableOpacity
          style={[styles.sendBtn, composerDisabled && styles.sendBtnDisabled]}
          onPress={send}
          disabled={composerDisabled}
          accessibilityRole="button"
          accessibilityLabel={noticeMode ? 'Save notice' : 'Send'}
        >
          {sending ? <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} /> : <Text style={styles.sendBtnText}>{noticeMode ? 'Save' : 'Send'}</Text>}
        </TouchableOpacity>
      </View>
      <Text style={styles.counter}>{input.length}/{chatRules.maxLength}</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: SPACING.MD },
  notice: { marginBottom: 6 },
  noticeToggleWrap: { alignSelf: 'flex-end', paddingVertical: 4 },
  noticeToggle: { color: COLORS.TEAL, fontSize: 12, fontWeight: '600' },
  list: { flex: 1 },
  listContent: { paddingVertical: 6 },
  beginning: { ...TEXT.DIM, color: COLORS.TEXT_PLACEHOLDER, textAlign: 'center', marginVertical: SPACING.MD },
  emptyText: { ...TEXT.ROW_DETAIL, fontSize: 13, textAlign: 'center', paddingVertical: SPACING.XL, transform: [{ scaleY: -1 }] },
  messageRow: {
    backgroundColor: withAlpha(COLORS.SURFACE_DEEP, 0.7),
    borderRadius: RADIUS.SM,
    padding: 10,
    marginBottom: 6,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.BORDER,
  },
  messageRowMine: { borderLeftColor: COLORS.TEAL },
  messageHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 2, gap: 6 },
  onlineDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: COLORS.GREEN },
  author: { ...TEXT.DIM, fontSize: 12, fontWeight: '700', flex: 1 },
  authorMine: { color: COLORS.TEAL },
  time: { ...TEXT.DIM, color: COLORS.TEXT_PLACEHOLDER },
  messageText: { ...TEXT.BODY, fontSize: 14 },
  systemRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: SPACING.SM, marginVertical: 4 },
  systemText: { ...TEXT.ROW_DETAIL, fontStyle: 'italic' },
  systemTime: { ...TEXT.DIM, fontSize: 10, color: COLORS.TEXT_PLACEHOLDER },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: SPACING.SM, paddingTop: 6 },
  input: {
    flex: 1,
    backgroundColor: COLORS.SURFACE_DEEP,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    color: COLORS.TEXT_PRIMARY,
    paddingHorizontal: SPACING.MD,
    paddingVertical: SPACING.SM,
    fontSize: 14,
    maxHeight: 100,
  },
  sendBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: SPACING.LG, paddingVertical: 10, minHeight: 40, justifyContent: 'center' },
  sendBtnDisabled: { opacity: 0.4 },
  sendBtnText: { ...TEXT.BUTTON },
  counter: { ...TEXT.DIM, fontSize: 10, color: COLORS.TEXT_PLACEHOLDER, textAlign: 'right', paddingVertical: 4 },
});
