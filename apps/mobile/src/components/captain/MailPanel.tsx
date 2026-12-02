// registry key: captain.mail (3.0 E6b) — collapsible `captain.mail`, open by default.
/**
 * Mail — the player's admin-mail inbox (was Settings › "Communications",
 * `CommunicationsCard`; moved to the Captain page in 3.0 E6b).
 * Collapsible Panel: unread messages show the count as the Panel value,
 * tapping one expands the body and marks it read, trash deletes it.
 * Publishes the unread count to the mail badge (the HeaderBar identity-row
 * dot that opens this page). Account-level pg feature — works on every
 * platform/season.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { trpc } from '../../../services/backend';
import { setUnreadMail } from '../../../services/mailBadge';
import { COLORS, SPACING, TEXT } from '../../theme';
import { Collapsible, EmptyState, LoadingState, Panel } from '../ui';

interface Mail {
  id: string;
  subject: string;
  body: string;
  isFeedbackReply: boolean;
  at: string;
  readAt: string | null;
}

export const MailPanel: React.FC = () => {
  const [mail, setMail] = useState<Mail[]>([]);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const unread = mail.filter((m) => !m.readAt).length;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = (await trpc.mail.list.query()) as Mail[];
      setMail(rows);
      setUnreadMail(rows.filter((m) => !m.readAt).length);
    } catch {
      // Backend unreachable — leave whatever we had.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openMessage = async (m: Mail) => {
    setOpenId(openId === m.id ? null : m.id);
    if (!m.readAt) {
      setMail((prev) => prev.map((x) => (x.id === m.id ? { ...x, readAt: new Date().toISOString() } : x)));
      setUnreadMail(mail.filter((x) => !x.readAt && x.id !== m.id).length);
      try {
        await trpc.mail.read.mutate({ mailId: m.id });
      } catch {
        // Re-sync on next load.
      }
    }
  };

  const deleteMessage = async (m: Mail) => {
    setMail((prev) => prev.filter((x) => x.id !== m.id));
    setUnreadMail(mail.filter((x) => !x.readAt && x.id !== m.id).length);
    try {
      await trpc.mail.remove.mutate({ mailId: m.id });
    } catch {
      void load();
    }
  };

  return (
    <Panel
      title="Mail"
      emoji="📨"
      accent={unread > 0 ? 'attention' : 'info'}
      subtitle="Messages from the game operators."
      value={unread > 0 ? `${unread} new` : undefined}
      collapsible
      storageKey="captain.mail"
    >
      {loading && mail.length === 0 && <LoadingState panels={1} />}
      {!loading && mail.length === 0 && <EmptyState text="No messages. All quiet on the comm channels." />}
      {mail.map((m) => (
        <View key={m.id} style={styles.mailRow}>
          <View style={styles.mailMain}>
            <Collapsible
              collapsed={openId !== m.id}
              onToggle={() => void openMessage(m)}
              accessibilityLabel={`${m.subject}${m.readAt ? '' : ', unread'}`}
              header={
                <View>
                  <View style={styles.mailHeader}>
                    {!m.readAt && <View style={styles.unreadDot} />}
                    <Text style={[styles.mailSubject, !m.readAt && styles.mailSubjectUnread]} numberOfLines={openId === m.id ? undefined : 1}>
                      {m.isFeedbackReply ? '↩ ' : ''}{m.subject}
                    </Text>
                  </View>
                  <Text style={styles.mailDate}>{new Date(m.at).toLocaleDateString()} {new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Text>
                </View>
              }
            >
              <Text style={styles.mailBody}>{m.body}</Text>
            </Collapsible>
          </View>
          <TouchableOpacity onPress={() => void deleteMessage(m)} style={styles.deleteBtn} accessibilityRole="button" accessibilityLabel="Delete message">
            <Text style={styles.deleteText}>🗑️</Text>
          </TouchableOpacity>
        </View>
      ))}
    </Panel>
  );
};

const styles = StyleSheet.create({
  mailRow: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: COLORS.BORDER,
    paddingVertical: 10,
  },
  mailMain: { flex: 1 },
  mailHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: COLORS.RED,
  },
  mailSubject: { ...TEXT.ROW_TITLE, fontWeight: '400', color: COLORS.TEXT_SECONDARY, flexShrink: 1 },
  mailSubjectUnread: { color: COLORS.TEXT_PRIMARY, fontWeight: '700' },
  mailDate: { ...TEXT.DIM, color: COLORS.TEXT_TERTIARY, marginTop: 2 },
  mailBody: { ...TEXT.BODY, color: COLORS.TEXT_SECONDARY, marginTop: SPACING.SM, lineHeight: 19 },
  deleteBtn: { paddingHorizontal: SPACING.SM, justifyContent: 'center' },
  deleteText: { fontSize: 16 },
});
