import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, useWindowDimensions } from 'react-native';
import { useGalaxy } from '../contexts/GalaxyContext';
import { usePlayerProfile } from '../contexts/PlayerProfileContext';
import { useSeasonCountdown } from '../hooks/useSeasonCountdown';
import { getLevelName, paragonLabel } from '../utils/playerRanks';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../theme';
import { HelpTip } from './help/HelpTip';
import { useCollapsed } from './ui/Collapsible';
import { VitalBar } from './shell/VitalBar';
import { TurnInfoSheet } from './shell/TurnInfoSheet';
import { useLevelProgress } from './shell/useLevelProgress';
import { formatCredits, headerStripLayout } from './shell/headerStrip';
import { onUnreadMail } from '../../services/mailBadge';
import { CaptainScreen } from '../screens/CaptainScreen';

/**
 * HeaderBar: the always-visible status strip (top bar + collapsible vitals).
 *
 *   row 1  the ORIGINAL top — captain + rank · Season Ends / Next +Turns
 *          clocks · galaxy + player count   (tap the name → Captain page:
 *          stats · trophies · unlock ladder · mail; unread mail = the dot
 *          beside the name, E6b #512)
 *   row 2  the strip — ⏳ turns · 💰 credits · 🛡 shields% · 🔩 hull% ▸
 *          (tap folds open the full stats: Turns w/ HelpTip + next grant,
 *          Credits wallet/bank, the shields + hull bars; fold is remembered)
 *   row 3  XP bar — progress inside the current level, always visible
 *
 * Every number is a server value handed down by App (player.me through
 * PlayerProfileContext); shields/hull are the same `enrollment.ship` numbers
 * the Ship tab reads. Turns still opens the TurnInfoSheet.
 */
interface HeaderBarProps {
  region?: string;
  turns: number;
  credits: number;
  bankCredits?: number;
  level?: number;
  xp?: number;
  /** Alignment score — picks the rank-title track when the server title is absent. */
  alignment?: number;
  /** Server-resolved rank title on the alignment track (#346). */
  rankTitle?: string;
  /** Legend rank past the level cap (#348); 0/absent hides it. */
  paragon?: number;
  displayName?: string;
  nextReset?: string; // ISO string of next reset time
  seasonEndDate?: string; // ISO string of season end time
  /** Tank / bank cap (server: player.maxTurns). */
  maxTurns?: number;
  /** Server regen shape (#337) — 'accrue' = banked turns. */
  turnRegenMode?: 'reset' | 'accrue';
  /** Turns one boundary pays (server: player.turnsPerCycle). */
  turnsPerCycle?: number;
  /** Identity row (3.0): the active ship's name and the captain's sector. */
  shipName?: string;
  sectorNumber?: number;
  /** Vitals (3.0): absent on a legacy season — the bars hide. */
  shields?: number;
  maxShields?: number;
  hull?: number;
  maxHull?: number;
}

/**
 * What the next boundary adds to THIS tank — arithmetic on server-provided
 * values only (cap, per-cycle grant, regen mode); no cycle constants here.
 */
export function nextTurnGrantFor(turns: number, maxTurns?: number, turnsPerCycle?: number, mode?: 'reset' | 'accrue'): number | null {
  if (!maxTurns) return null;
  const room = Math.max(0, maxTurns - turns);
  return mode === 'accrue' && turnsPerCycle ? Math.min(turnsPerCycle, room) : room;
}

const getDifficultyIcon = (difficulty?: string) => {
  switch (difficulty) {
    case 'easy': return '🌱';
    case 'normal': return '⚡';
    case 'hard': return '💀';
    default: return '🌌';
  }
};

export const HeaderBar: React.FC<HeaderBarProps> = ({
  region, turns, credits, bankCredits, level, xp, alignment, rankTitle, paragon, displayName, nextReset, seasonEndDate,
  maxTurns, turnRegenMode, turnsPerCycle, shipName, sectorNumber, shields, maxShields, hull, maxHull,
}) => {
  const { currentGalaxy } = useGalaxy();
  const { refreshProfile } = usePlayerProfile();
  const [countdown, setCountdown] = useState<string>('');
  const [turnsOpen, setTurnsOpen] = useState(false);
  const seasonCountdown = useSeasonCountdown(seasonEndDate);
  const levelProgress = useLevelProgress(xp, level);
  const [vitalsFolded, setVitalsFolded] = useCollapsed('header.vitals', true);
  const [captainOpen, setCaptainOpen] = useState(false);
  const { width: windowWidth } = useWindowDimensions();
  // Unread admin mail (mailBadge pub/sub: App polls, the Mail panel publishes)
  // — the dot beside the name, since Mail now lives on the Captain page.
  const [unreadMail, setUnreadMail] = useState(0);
  useEffect(() => onUnreadMail(setUnreadMail), []);

  // Held in a ref so the 1s ticker below is never torn down and rebuilt just
  // because the context handed back a new callback identity.
  const refreshProfileRef = React.useRef(refreshProfile);
  refreshProfileRef.current = refreshProfile;

  // Update turn reset countdown timer
  // Uses a local ref for the target time (the server's nextTurnReset); on
  // expiry it zeroes and waits for the refreshed server boundary.
  const resetTargetRef = React.useRef<number>(0);

  useEffect(() => {
    if (!nextReset) return;
    resetTargetRef.current = new Date(nextReset).getTime();
  }, [nextReset]);

  useEffect(() => {
    if (!nextReset) return;

    const updateTimer = () => {
      const now = new Date().getTime();
      const timeLeft = resetTargetRef.current - now;

      // Timer expired — the turn cycle just rolled over with the app open.
      if (timeLeft <= 0) {
        // Turn regeneration is LAZY server-side: the tank refills on the next
        // `player.me`, and nothing is pushed down the socket at the boundary.
        // Pull it NOW rather than sit on a stale count until the 60s
        // safety-net poll comes round (PlayerProfileContext). The refreshed
        // `nextReset` prop then re-seeds the target with the server's own
        // boundary. No client-side guess at the next boundary: the cycle
        // length is season config (12h under banked turns, #337), so the
        // ticker just says so until the server answers. One pull per expiry.
        if (resetTargetRef.current !== 0) void refreshProfileRef.current();
        resetTargetRef.current = 0;
        setCountdown('Refilling...');
        return;
      }

      const hours = Math.floor(timeLeft / (1000 * 60 * 60));
      const minutes = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((timeLeft % (1000 * 60)) / 1000);

      if (hours > 0) {
        setCountdown(`${hours}h ${minutes}m`);
      } else if (minutes > 0) {
        setCountdown(`${minutes}m ${seconds}s`);
      } else {
        setCountdown(`${seconds}s`);
      }
    };

    updateTimer(); // Initial update
    const interval = setInterval(updateTimer, 1000);

    return () => clearInterval(interval);
  }, [nextReset]);

  const nextGrant = nextTurnGrantFor(turns, maxTurns, turnsPerCycle, turnRegenMode);
  const refillAt = nextReset ? new Date(nextReset) : null;
  const refillTime = refillAt && !Number.isNaN(refillAt.getTime())
    ? refillAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;
  // Banked turns (#337): "+500 at 19:00" — the grant the next server
  // boundary pays (capped at the bank), in the captain's local time.
  const nextGrantLabel =
    turnRegenMode !== 'accrue' || nextGrant === null
      ? null
      : nextGrant === 0
        ? 'bank full'
        : refillTime
          ? `+${nextGrant.toLocaleString()} at ${refillTime}`
          : `+${nextGrant.toLocaleString()} next cycle`;
  const countdownLabel = turnRegenMode === 'accrue' ? 'Next +turns' : 'Next reset';

  const rankLine = level !== undefined
    ? `${getLevelName(level, alignment, rankTitle)} · L${level}${paragon ? ` · ${paragonLabel(paragon)}` : ''}`
    : '';
  const whereLine = [shipName, sectorNumber !== undefined ? `Sector ${sectorNumber}` : region]
    .filter(Boolean)
    .join(' · ');
  const galaxyInfo = currentGalaxy
    ? { name: `${getDifficultyIcon(currentGalaxy.difficulty)} ${currentGalaxy.name}`, players: `${currentGalaxy.currentPlayers}/${currentGalaxy.maxPlayers} players` }
    : null;

  const hasVitals = typeof shields === 'number' && typeof hull === 'number';
  const lowTurns = turns < 10;

  const pct = (v?: number, m?: number) => (typeof v === 'number' && m ? `${Math.round((v / m) * 100)}%` : null);
  const shieldPct = pct(shields, maxShields ?? shields);
  const hullPct = pct(hull, maxHull ?? hull);
  const hullLow = typeof hull === 'number' && (maxHull ?? hull) > 0 && hull / (maxHull ?? hull) < 0.25;
  // Row 2 is ONE line sized to the window (#588) — credits can never wrap away.
  const strip = headerStripLayout({ turns, maxTurns, credits, shieldPct, hullPct, windowWidth });
  const stripColour = (key: string) =>
    key === 'turns' ? (lowTurns ? COLORS.RED : undefined)
    : key === 'shields' ? COLORS.BLUE
    : key === 'hull' ? (hullLow ? COLORS.RED : COLORS.GREEN)
    : undefined;

  return (
    <View style={styles.container}>
      {/* Row 1 — the original top: captain + rank · clocks · galaxy. */}
      <View style={styles.playerRow}>
        <TouchableOpacity
          style={styles.playerInfo}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={`${displayName || 'Captain'}${rankLine ? `, ${rankLine}` : ''}${unreadMail > 0 ? `, ${unreadMail} unread mail` : ''}. Opens the Captain page`}
          onPress={() => setCaptainOpen(true)}
        >
          <View style={styles.nameRow}>
            <Text style={styles.callsignText} numberOfLines={1}>{displayName || 'Captain'}</Text>
            {unreadMail > 0 ? (
              <View style={styles.mailDot} accessibilityElementsHidden>
                <Text style={styles.mailDotText}>{unreadMail > 9 ? '9+' : unreadMail}</Text>
              </View>
            ) : null}
          </View>
          {rankLine ? <Text style={styles.rankText} numberOfLines={1}>{rankLine}</Text> : null}
        </TouchableOpacity>

        {(countdown || seasonCountdown?.formatted) && (
          <View style={styles.countdownContainer}>
            {seasonCountdown?.formatted && (
              <View style={styles.countdownItem}>
                <Text style={styles.countdownLabel}>Season Ends</Text>
                <Text style={[styles.countdownText, { color: seasonCountdown.color }]}>{seasonCountdown.formatted}</Text>
              </View>
            )}
            {countdown ? (
              <View style={styles.countdownItem}>
                <Text style={styles.countdownLabel}>{turnRegenMode === 'accrue' ? 'Next +Turns' : 'Next Reset'}</Text>
                <Text style={styles.countdownText}>{countdown}</Text>
              </View>
            ) : null}
          </View>
        )}

        <View style={styles.locationInfo}>
          <Text style={styles.regionText} numberOfLines={1}>{galaxyInfo ? galaxyInfo.name : region || 'Big Bang Smugglers'}</Text>
          {galaxyInfo ? <Text style={styles.galaxySubtitle} numberOfLines={1}>{galaxyInfo.players}</Text> : null}
        </View>
      </View>

      {/* Row 2: the vitals strip. Tap to fold the full stats open; remembered.
          When expanded, the summary items give way to a dim "Hide details" line
          so the same numbers never show twice. */}
      <TouchableOpacity
        style={styles.strip}
        onPress={() => setVitalsFolded(!vitalsFolded)}
        accessibilityRole="button"
        accessibilityState={{ expanded: !vitalsFolded }}
        accessibilityLabel={
          vitalsFolded
            ? `${turns} turns, ${credits} credits${shieldPct ? `, shields ${shieldPct}` : ''}${hullPct ? `, hull ${hullPct}` : ''}. Expand details`
            : 'Hide details'
        }
      >
        {vitalsFolded ? (
          <View style={styles.stripItems}>
            {strip.items.map((item, i) => (
              <Text
                key={item.key}
                numberOfLines={1}
                maxFontSizeMultiplier={1.2}
                style={[
                  styles.stripItem,
                  { fontSize: strip.fontSize, marginLeft: i === 0 ? 0 : strip.gap },
                  item.canShrink ? styles.stripItemShrink : styles.stripItemFixed,
                  stripColour(item.key) ? { color: stripColour(item.key) } : null,
                ]}
              >
                {item.text}
              </Text>
            ))}
          </View>
        ) : (
          <Text style={styles.hideDetails}>Hide details</Text>
        )}
        <Text style={styles.chevron}>{vitalsFolded ? '▸' : '▾'}</Text>
      </TouchableOpacity>

      {/* Row 3 — XP inside the current level (bounds from the server ladder). Always visible. */}
      {xp !== undefined && (
        <View style={styles.xpRow}>
          <VitalBar
            label="XP"
            emoji="✦"
            value={levelProgress ? levelProgress.into : 1}
            max={levelProgress?.span ?? 1}
            accent="info"
            valueText={
              levelProgress && levelProgress.span !== null
                ? `${levelProgress.into.toLocaleString()} / ${levelProgress.span.toLocaleString()} to L${levelProgress.level + 1}`
                : `${xp.toLocaleString()} XP`
            }
            accessibilityLabel={`${xp} XP`}
          />
        </View>
      )}

      {/* Folded-open details: the original stats trio + the bars. */}
      {!vitalsFolded && (
        <View style={styles.details}>
          <View style={styles.statsContainer}>
            <TouchableOpacity
              style={styles.stat}
              onPress={() => setTurnsOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={`${turns}${maxTurns ? ` of ${maxTurns}` : ''} turns remaining${lowTurns ? ', low turns warning' : ''}. Opens turn details`}
            >
              <View style={styles.statLabelRow}>
                <Text style={styles.statLabel}>Turns</Text>
                {/* #1230 NPE-1 Phase 2: explain "Turns" — the #1 new-player confusion */}
                <HelpTip term="Turns" />
              </View>
              <Text style={[styles.statValue, lowTurns && styles.lowTurns]}>
                {maxTurns ? `${turns.toLocaleString()} / ${maxTurns.toLocaleString()}` : turns}
              </Text>
              <Text style={styles.bankLabel}>{nextGrantLabel ?? (countdown ? `${countdownLabel} ${countdown}` : 'tap for details')}</Text>
            </TouchableOpacity>
            <View style={styles.stat} accessibilityLabel={`${credits} credits${bankCredits ? `, ${bankCredits} banked` : ''}`}>
              <Text style={styles.statLabel}>Credits</Text>
              <Text style={styles.statValue}>
                {formatCredits(credits)}{bankCredits !== undefined && bankCredits > 0 ? ` / ${formatCredits(bankCredits)}` : ''}
              </Text>
              <Text style={styles.bankLabel}>{bankCredits !== undefined && bankCredits > 0 ? 'wallet / bank' : ' '}</Text>
            </View>
            {whereLine ? (
              <View style={styles.stat}>
                <Text style={styles.statLabel}>Ship</Text>
                <Text style={styles.statValue} numberOfLines={1}>{shipName ?? '—'}</Text>
                <Text style={styles.bankLabel}>{sectorNumber !== undefined ? `Sector ${sectorNumber}` : region ?? ' '}</Text>
              </View>
            ) : null}
          </View>
          {hasVitals && (
            <View style={styles.bars}>
              <VitalBar label="Shields" emoji="🛡" value={shields} max={maxShields ?? shields} accent="federation" criticalBelow={0.25} />
              {/* Hull (hull spec §9): the only stat whose zero destroys the ship. */}
              <VitalBar label="Hull" emoji="🔩" value={hull} max={maxHull ?? hull} accent="economy" criticalBelow={0.25} style={styles.barGap} />
            </View>
          )}
        </View>
      )}

      <TurnInfoSheet
        visible={turnsOpen}
        onClose={() => setTurnsOpen(false)}
        turns={turns}
        maxTurns={maxTurns}
        countdown={countdown}
        countdownLabel={countdownLabel}
        nextGrantLabel={nextGrantLabel}
        turnRegenMode={turnRegenMode}
        seasonEnds={seasonCountdown?.formatted ? { formatted: seasonCountdown.formatted, color: seasonCountdown.color } : null}
        galaxy={galaxyInfo}
      />
      <CaptainScreen
        visible={captainOpen}
        onClose={() => setCaptainOpen(false)}
        displayName={displayName || 'Captain'}
        rankLine={rankLine}
        level={level}
        xp={xp}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    ...SURFACE.panel,
    paddingVertical: SPACING.SM,
    marginHorizontal: SPACING.LG,
    marginTop: SPACING.SM,
    marginBottom: SPACING.MD,
    borderRadius: RADIUS.LG,
  },
  // Row 1 — the original's three columns.
  playerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  playerInfo: { flex: 1 },
  nameRow: { flexDirection: 'row', alignItems: 'center' },
  callsignText: { color: COLORS.TEAL, fontSize: 16, fontWeight: '700', flexShrink: 1 },
  // Unread-mail count beside the name (the Captain page holds Mail, E6b).
  mailDot: { marginLeft: 6, minWidth: 16, height: 16, paddingHorizontal: 4, borderRadius: 8, backgroundColor: COLORS.RED, alignItems: 'center', justifyContent: 'center' },
  mailDotText: { color: COLORS.TEXT_PRIMARY, fontSize: 10, fontWeight: '700', lineHeight: 12 },
  rankText: { ...TEXT.SECTION, marginTop: 2 },
  countdownContainer: { alignItems: 'center', justifyContent: 'center', minWidth: 100, gap: 6 },
  countdownItem: { alignItems: 'center' },
  countdownLabel: { ...TEXT.DIM, fontSize: 10, marginBottom: 1, textAlign: 'center' },
  countdownText: { color: COLORS.TEAL, fontSize: 12, fontWeight: '600', textAlign: 'center' },
  locationInfo: { alignItems: 'flex-end', flex: 1 },
  regionText: { ...TEXT.ROW_TITLE, fontSize: 14, textAlign: 'right' },
  galaxySubtitle: { ...TEXT.DIM, marginTop: 1, textAlign: 'right' },
  // Row 2 — the strip.
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: SPACING.SM,
    paddingTop: SPACING.SM,
    borderTopWidth: 1,
    borderTopColor: COLORS.BORDER,
  },
  // ONE line, never wraps (#588): only turns may ellipsize; the row grows
  // without a 0 basis (flexGrow, not flex: 1) and minWidth 0 lets RNW shrink it.
  stripItems: { flexGrow: 1, flexShrink: 1, minWidth: 0, flexDirection: 'row', flexWrap: 'nowrap', alignItems: 'center', marginRight: SPACING.XS },
  stripItem: { ...TEXT.ROW_TITLE, fontSize: 13 },
  stripItemShrink: { flexShrink: 1, minWidth: 0 },
  stripItemFixed: { flexShrink: 0 },
  // Expanded: the dim line that replaces the summary (chevron stays right-aligned).
  hideDetails: { ...TEXT.DIM, flex: 1, textAlign: 'right', marginRight: SPACING.XS },
  chevron: { color: COLORS.TEXT_SECONDARY, fontSize: 14, width: 14, textAlign: 'center' },
  lowTurns: { color: COLORS.RED },
  // Row 3 — XP.
  xpRow: { marginTop: 6 },
  // Folded-open details.
  details: { marginTop: SPACING.SM },
  statsContainer: { flexDirection: 'row', justifyContent: 'space-around', alignItems: 'flex-start' },
  stat: { alignItems: 'center', minWidth: 60, flex: 1 },
  statLabelRow: { flexDirection: 'row', alignItems: 'center' },
  statLabel: { ...TEXT.DIM, fontSize: 11, marginBottom: 2, textAlign: 'center' },
  statValue: { ...TEXT.ROW_TITLE, fontSize: 14, fontWeight: '700', textAlign: 'center' },
  bankLabel: { ...TEXT.DIM, fontSize: 9, color: COLORS.TEXT_TERTIARY, marginTop: 1, textAlign: 'center' },
  bars: { marginTop: SPACING.SM },
  barGap: { marginTop: 6 },
});
