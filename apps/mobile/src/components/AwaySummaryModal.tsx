import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { BoundedModalCard } from './BoundedModalCard';
import { PanelSection, Row } from './ui';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../theme';

export interface AwayFeedItem {
  id: string;
  category?: string | null;
  type?: string | null;
  title?: string | null;
  message?: string | null;
  severity?: string | null;
  timestamp?: string | null;
}

export interface AwayMissionItem {
  id: string;
  title: string;
  type?: string | null;
  expiresAt?: string | null;
  hoursUntilExpiry: number;
}

/** #368 — one server-worded passive line (dividends, tills, levy, turns, …). */
export interface AwayLine {
  key: string;
  tone: 'gain' | 'loss' | 'warn' | 'info';
  amount: number | null;
  text: string;
}

export interface AwaySummary {
  awaySince: string;
  daysAway: number;
  turns: {
    available: number;
    max: number;
    refillsWhileAway: number;
    /** Turns credited while away (null from a server before #368). */
    banked?: number | null;
  };
  /** Passive lines in display order (empty from a server before #368). */
  lines?: AwayLine[];
  feed: {
    total: number;
    attacks: number;
    items: AwayFeedItem[];
  };
  expiringMissions: {
    total: number;
    items: AwayMissionItem[];
  };
}

interface AwaySummaryModalProps {
  visible: boolean;
  summary: AwaySummary | null;
  onClose: () => void;
}

const categoryIcon = (category?: string | null): string => {
  const icons: Record<string, string> = {
    combat: '⚔️',
    economy: '💰',
    mission: '📋',
    planet: '🌍',
    season: '🏆',
    system: '⚙️',
    admin: '🔧',
    player: '📣',
  };
  return (category && icons[category]) || '📡';
};

const LINE_ICONS: Record<string, string> = {
  turns_banked: '⚡',
  turn_bank_full: '⚡',
  planet_export: '🌍',
  planet_output: '📦',
  planet_storage_full: '⚠️',
  trading_post_sales: '🏪',
  till_auto_banked: '🏦',
  port_levy: '🏴',
  port_upkeep: '🏴',
  port_stake_dividend: '🤝',
  intel_alerts: '📡',
  heat_cooled: '❄️',
};

const lineIcon = (l: AwayLine): string =>
  LINE_ICONS[l.key] ?? (l.tone === 'warn' ? '⚠️' : l.tone === 'gain' ? '💰' : l.tone === 'loss' ? '💸' : '•');

/** Tone → colour by meaning: gain = economy green, loss = danger red, warn = attention gold. */
const toneColour = (tone: AwayLine['tone']) =>
  tone === 'gain' ? COLORS.GREEN : tone === 'loss' ? COLORS.RED : tone === 'warn' ? COLORS.GOLD : COLORS.TEXT_PRIMARY;

/**
 * AwaySummaryModal (#1239 QOL-3) — "While You Were Away", once per session.
 * 3.0 E5: on BoundedModalCard (pinned header + GOT IT footer, scrolling
 * body of Rows); the headline counts and every section are unchanged.
 */
export const AwaySummaryModal: React.FC<AwaySummaryModalProps> = ({ visible, summary, onClose }) => {
  if (!summary) return null;

  const { turns, feed, expiringMissions, daysAway } = summary;
  const feedPreview = feed.items.slice(0, 6);
  // The expiring-missions section below already lists those one by one.
  const lines = (summary.lines ?? []).filter((l) => l.key !== 'missions_expiring');
  const hasTurnLine = lines.some((l) => l.key === 'turns_banked');

  return (
    <BoundedModalCard
      visible={visible}
      onClose={onClose}
      closeLabel="Close summary"
      cardStyle={styles.card}
      header={
        <View style={styles.header}>
          <Text style={styles.title}>👋 While You Were Away</Text>
          <Text style={styles.subtitle}>
            {daysAway >= 1
              ? `Here's what changed over the last ${daysAway} day${daysAway === 1 ? '' : 's'}.`
              : "Here's what changed since your last visit."}
          </Text>
        </View>
      }
      footer={
        <TouchableOpacity style={styles.button} onPress={onClose} accessibilityRole="button" accessibilityLabel="Got it">
          <Text style={styles.buttonText}>GOT IT</Text>
        </TouchableOpacity>
      }
    >
      {/* Headline counts */}
      <View style={styles.headlineRow}>
        <Headline value={turns.available} label="Turns" sub={`/ ${turns.max}`} />
        <Headline value={feed.attacks} label="Attacks" highlight={feed.attacks > 0} />
        <Headline value={expiringMissions.total} label="Expiring" highlight={expiringMissions.total > 0} />
      </View>

      {!hasTurnLine && turns.refillsWhileAway > 0 && (
        <Text style={styles.turnsNote}>
          ⚡ {turns.refillsWhileAway} turn cycle{turns.refillsWhileAway === 1 ? '' : 's'} paid out while you were gone.
        </Text>
      )}

      {/* #368: what the passive systems did while you were gone */}
      {lines.length > 0 && (
        <>
          <PanelSection title="💰 WHILE YOU WERE GONE" />
          {lines.map((l, i) => (
            <Row
              key={`${l.key}-${i}`}
              emoji={lineIcon(l)}
              title={l.text}
              style={styles.row}
              value={<Text style={[styles.toneDot, { color: toneColour(l.tone) }]}>●</Text>}
            />
          ))}
        </>
      )}

      {/* Expiring missions */}
      {expiringMissions.items.length > 0 && (
        <>
          <PanelSection title="⏳ EXPIRING SOON" />
          {expiringMissions.items.map((m) => (
            <Row
              key={m.id}
              emoji="📋"
              title={m.title}
              style={styles.row}
              value={<Text style={styles.warnValue}>{m.hoursUntilExpiry <= 0 ? 'now' : `${m.hoursUntilExpiry}h`}</Text>}
            />
          ))}
        </>
      )}

      {/* Feed activity */}
      {feedPreview.length > 0 && (
        <>
          <PanelSection title={`📡 ACTIVITY (${feed.total})`} />
          {feedPreview.map((f) => (
            <Row key={f.id} emoji={categoryIcon(f.category)} title={`${f.title ? `${f.title} — ` : ''}${f.message || f.type || 'Update'}`} style={styles.row} />
          ))}
          {feed.total > feedPreview.length && (
            <Text style={styles.moreNote}>+{feed.total - feedPreview.length} more in your Feed</Text>
          )}
        </>
      )}

      {feed.items.length === 0 && expiringMissions.items.length === 0 && lines.length === 0 && (
        <Text style={styles.emptyNote}>No direct activity — your fleet held steady. Fly safe, Captain.</Text>
      )}
    </BoundedModalCard>
  );
};

const Headline = ({
  value,
  label,
  sub,
  highlight,
}: {
  value: number;
  label: string;
  sub?: string;
  highlight?: boolean;
}) => (
  <View style={styles.headline}>
    <Text style={[styles.headlineValue, highlight && styles.headlineValueWarn]}>
      {value}
      {sub ? <Text style={styles.headlineSub}>{sub}</Text> : null}
    </Text>
    <Text style={styles.headlineLabel}>{label}</Text>
  </View>
);

const styles = StyleSheet.create({
  card: {
    ...SURFACE.modal,
    maxWidth: 400,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.TEAL,
  },
  header: { marginBottom: SPACING.MD },
  title: {
    ...TEXT.PAGE_TITLE,
    color: COLORS.TEAL,
    fontSize: 20,
    textAlign: 'center',
    marginBottom: 6,
    letterSpacing: 1,
  },
  subtitle: {
    ...TEXT.SECTION,
    fontSize: 13,
    textAlign: 'center',
  },
  headlineRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    marginBottom: SPACING.MD,
  },
  headline: {
    alignItems: 'center',
    flex: 1,
  },
  headlineValue: {
    color: COLORS.TEAL,
    fontSize: 26,
    fontWeight: '700',
  },
  headlineValueWarn: {
    color: COLORS.GOLD,
  },
  headlineSub: {
    ...TEXT.ROW_DETAIL,
    fontSize: 13,
    fontWeight: '500',
  },
  headlineLabel: {
    ...TEXT.DIM,
    letterSpacing: 1,
    marginTop: 2,
  },
  turnsNote: {
    ...TEXT.ROW_DETAIL,
    color: COLORS.BLUE,
    fontSize: 13,
    textAlign: 'center',
    marginBottom: SPACING.MD,
  },
  row: { paddingVertical: 4 },
  toneDot: { fontSize: 10, marginLeft: SPACING.SM },
  warnValue: {
    ...TEXT.PANEL_VALUE,
    color: COLORS.GOLD,
    marginLeft: SPACING.SM,
  },
  moreNote: {
    ...TEXT.ROW_DETAIL,
    fontStyle: 'italic',
    marginTop: 2,
  },
  emptyNote: {
    ...TEXT.ROW_DETAIL,
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: SPACING.MD,
  },
  button: {
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingVertical: SPACING.MD,
    alignItems: 'center',
    marginTop: SPACING.SM,
  },
  buttonText: {
    ...TEXT.BUTTON,
    fontSize: 16,
    letterSpacing: 1,
  },
});
