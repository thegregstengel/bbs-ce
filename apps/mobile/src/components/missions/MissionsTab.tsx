import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, StyleSheet, RefreshControl } from 'react-native';
import {
  getStreakStatus,
  claimStreakReward,
  getPlayerGoals,
  claimGoalReward,
  claimEpicGoal,
  recommissionEpicGoal,
  getEvents,
  claimEventReward,
} from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';
import { useGalaxy } from '../../contexts/GalaxyContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { EmptyState, LoadingState, Panel, Row } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';
import { ActionButton, Hint } from '../ship/controls';

/** "250k" / "1.5M" — the re-commission fee on its button. */
function formatFee(credits: number): string {
  if (credits >= 1_000_000) return `${+(credits / 1_000_000).toFixed(2)}M`;
  if (credits >= 1_000) return `${+(credits / 1_000).toFixed(1)}k`;
  return String(credits);
}

/**
 * MissionsTab — Ship › Missions: the one home for everything the GALAXY
 * asks of you (moved from Feed, comms-hub v0.3 §1.4). Player-made
 * obligations (posted bounties, exposure, registry claims) live on
 * Ship › Stats › Standing.
 *
 * 3.0 E3 (#509) layout — registry keys in parentheses:
 * - "Missions" header Panel with the Daily Streak as its value (🔥 n) and
 *   the milestone claim inside (`missions.streak`)
 * - Events (`missions.events`, open) · Season Goals (`missions.goals`) ·
 *   Epic Commissions (`missions.epic`) = collapsible Panels, one Row-block
 *   per mission with objective rows and a claim action
 *
 * All data crosses the platform seam in services/actions.ts — this component
 * fetches everything itself and works on both pg and legacy seasons.
 */
export const MissionsTab: React.FC = () => {
  const { toast } = useToast();
  const { currentGalaxy } = useGalaxy();

  // Streak state
  const [streakData, setStreakData] = useState<any>(null);
  const [claimingMilestone, setClaimingMilestone] = useState<number | null>(null);

  // Goals state (#1047)
  const [goalsData, setGoalsData] = useState<any[] | null>(null);
  const [claimingGoalKey, setClaimingGoalKey] = useState<string | null>(null);

  // Epic commissions (grant-only hulls; pg seasons)
  const [epicGoalsData, setEpicGoalsData] = useState<any[]>([]);
  const [claimingEpicId, setClaimingEpicId] = useState<string | null>(null);

  // Events state (Epic #1094, E8)
  const [eventsData, setEventsData] = useState<any[] | null>(null);
  const [claimingEventId, setClaimingEventId] = useState<string | null>(null);

  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadStreakData = async () => {
    try {
      const response = await getStreakStatus();
      if (response.ok && response.data) {
        setStreakData(response.data);
      }
    } catch (err) {
      console.error('Error loading streak data:', err);
    }
  };

  const handleClaimStreak = async (milestone: number) => {
    try {
      setClaimingMilestone(milestone);
      const response = await claimStreakReward({ milestoneDay: milestone });
      if (response.ok) {
        toast.success('Streak Reward Claimed!', response.data?.message || `You claimed the ${milestone}-day streak reward!`);
        await loadStreakData();
      } else {
        toast.error('Claim Failed', response.message || 'Unable to claim streak reward');
      }
    } catch (err) {
      console.error('Error claiming streak:', err);
      toast.error('Claim Failed', 'Unable to claim streak reward');
    } finally {
      setClaimingMilestone(null);
    }
  };

  const loadGoals = async () => {
    try {
      const response = await getPlayerGoals();
      if (response.ok && response.data) {
        setGoalsData(response.data.goals || []);
        setEpicGoalsData(response.data.epicGoals || []);
      }
    } catch (err) {
      console.error('Error loading goals:', err);
    }
  };

  const handleClaimEpic = async (goalId: string) => {
    try {
      setClaimingEpicId(goalId);
      const response = await claimEpicGoal({ goalId });
      if (response.ok) {
        toast.success('Commissioned!', response.data?.message || 'Your epic hull is waiting in the garage.');
        await loadGoals();
      } else {
        toast.error('Claim Failed', response.message || 'Unable to claim the commission');
      }
    } catch (err) {
      console.error('Error claiming epic goal:', err);
      toast.error('Claim Failed', 'Unable to claim the commission');
    } finally {
      setClaimingEpicId(null);
    }
  };

  // #383: rebuild a lost epic — the fee is on the button, once per season.
  const handleRecommissionEpic = async (goalId: string) => {
    try {
      setClaimingEpicId(goalId);
      const response = await recommissionEpicGoal({ goalId });
      if (response.ok) {
        toast.success('Re-commissioned!', response.data?.message || 'Your epic hull is waiting in the garage.');
        await loadGoals();
      } else {
        toast.error('Re-commission Failed', response.message || 'Unable to re-commission');
      }
    } catch (err) {
      console.error('Error re-commissioning epic:', err);
      toast.error('Re-commission Failed', 'Unable to re-commission');
    } finally {
      setClaimingEpicId(null);
    }
  };

  const loadEvents = async () => {
    try {
      const response = await getEvents();
      if (response.ok && response.data) setEventsData(response.data.events || []);
    } catch (err) {
      console.error('Error loading events:', err);
    }
  };

  const handleClaimGoal = async (goalId: string, tierName: string) => {
    const key = `${goalId}:${tierName}`;
    try {
      setClaimingGoalKey(key);
      const response = await claimGoalReward({ goalId, tierName });
      if (response.ok) {
        toast.success('Goal Reward Claimed!', response.data?.message || `Claimed the ${tierName} tier reward.`);
        await loadGoals();
      } else {
        toast.error('Claim Failed', response.message || 'Unable to claim goal reward');
      }
    } catch (err) {
      console.error('Error claiming goal:', err);
      toast.error('Claim Failed', 'Unable to claim goal reward');
    } finally {
      setClaimingGoalKey(null);
    }
  };

  const handleClaimEvent = async (eventId: string) => {
    try {
      setClaimingEventId(eventId);
      const response = await claimEventReward({ eventId });
      if (response.ok) {
        const r = response.data?.rewards || {};
        const parts: string[] = [];
        if (r.credits) parts.push(`${Number(r.credits).toLocaleString()} cr`);
        if (r.xp) parts.push(`${r.xp} XP`);
        if (r.turns) parts.push(`${r.turns} turns`);
        if (r.alignment) parts.push(`${r.alignment > 0 ? '+' : ''}${r.alignment} alignment`);
        toast.success('Event Reward Claimed!', parts.join(' · ') || 'Reward claimed!');
        await loadEvents();
      } else {
        toast.error('Claim Failed', response.message || 'Unable to claim event reward');
      }
    } catch (err) {
      console.error('Error claiming event:', err);
      toast.error('Claim Failed', 'Unable to claim event reward');
    } finally {
      setClaimingEventId(null);
    }
  };

  const loadAll = async () => {
    await Promise.all([loadStreakData(), loadEvents(), loadGoals()]);
  };

  // The tab is conditionally rendered by ShipScreen, so mount = tab selected.
  // Reload whenever the galaxy changes too (fresh season, fresh boards).
  useEffect(() => {
    setInitialLoading(true);
    loadAll().finally(() => setInitialLoading(false));
  }, [currentGalaxy?.galaxyId]);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await loadAll();
    } finally {
      setRefreshing(false);
    }
  };

  // ---- Streak (#1046) — the header Panel's value + milestone claim --------
  // Backend getStreakStatus returns { count, bestStreak, graceAvailable(boolean),
  // milestonesClaimed, nextMilestone } (#1046).
  const streakCount: number = streakData?.count || 0;
  const streakBest: number = streakData?.bestStreak || 0;
  const streakClaimed: number[] = streakData?.milestonesClaimed || [];
  const nextMilestone: number | null = streakData?.nextMilestone ?? null;
  const canClaimMilestone = !!nextMilestone && streakCount >= nextMilestone && !streakClaimed.includes(nextMilestone);
  const streakSubtitle = streakData
    ? `${streakCount > 0 ? `Playing ${streakCount} day${streakCount === 1 ? '' : 's'} in a row · ` : 'Play daily to build a streak · '}Best: ${streakBest} days${
        streakData.graceAvailable ? ' · Grace day available' : ''
      }${nextMilestone && !canClaimMilestone ? ` · Next milestone: ${nextMilestone} days` : ''}`
    : 'Events, season goals, and your daily streak. Progress tracks automatically — claim rewards here.';

  const rewardsLine = (rewards: any): string => {
    const parts: string[] = [];
    if (rewards?.credits) parts.push(`💰 ${Number(rewards.credits).toLocaleString()} credits`);
    if (rewards?.xp) parts.push(`🌟 ${rewards.xp} XP`);
    if (rewards?.turns) parts.push(`⏳ ${rewards.turns} turns`);
    if (rewards?.alignment) parts.push(`${rewards.alignment > 0 ? '🛡️ +' : '☠️ '}${rewards.alignment} standing`);
    return parts.join(' • ');
  };

  // ---- Events board (Epic #1094, E8) ------------------------------------
  const renderEvents = () => {
    const events = eventsData || [];
    if (events.length === 0) return null;
    const ready = events.filter((e: any) => e.claimable).length;
    const statusLabel = (event: any) => (event.status === 'claimed' ? '✅ Claimed' : event.claimable ? '🎁 Reward Ready' : '⚡ In Progress');
    return (
      <Panel title="Events" emoji="📅" value={ready > 0 ? `🎁 ${ready} ready` : `${events.length}`} accent={ready > 0 ? 'attention' : 'info'} collapsible storageKey="missions.events">
        {events.map((event: any) => {
          const line = rewardsLine(event.rewards);
          return (
            <View key={event.id} style={styles.mission}>
              <Row title={`${event.title}${event.badge ? `  ${event.badge}` : ''}`} detail={event.description} value={<Text style={styles.chip}>{statusLabel(event)}</Text>} />
              {(event.objectives || []).map((o: any) => {
                const done = (o.progress || 0) >= (o.count || 1);
                return (
                  <View key={o.id} style={styles.objective}>
                    <Text style={styles.objectiveText}>
                      {done ? '✅' : '🔲'} {o.description}
                    </Text>
                    <Text style={styles.progress}>
                      {o.progress || 0}/{o.count}
                    </Text>
                  </View>
                );
              })}
              {line ? <Hint tone="info">{line}</Hint> : null}
              {event.claimable && (
                <ActionButton label={claimingEventId === event.id ? 'Claiming...' : 'Claim Reward'} onPress={() => handleClaimEvent(event.id)} disabled={claimingEventId === event.id} />
              )}
            </View>
          );
        })}
      </Panel>
    );
  };

  // ---- Goals (#1047) — the season ladder, Bronze/Silver/Gold tiers --------
  const renderGoals = () => {
    const goals = goalsData || [];
    if (goals.length === 0) return null;
    const tierEmoji: Record<string, string> = { Bronze: '🥉', Silver: '🥈', Gold: '🥇' };
    const totalReady = goals.reduce((n: number, goal: any) => {
      const completed = goal.tiersCompleted || [];
      const claimed = goal.tiersClaimed || [];
      return n + (goal.tiers || []).filter((t: any) => completed.includes(t.name) && !claimed.includes(t.name)).length;
    }, 0);
    return (
      <Panel title="Season Goals" emoji="🏁" value={totalReady > 0 ? `🎁 ${totalReady} ready` : `${goals.length}`} accent={totalReady > 0 ? 'attention' : 'info'} collapsible storageKey="missions.goals">
        {goals.map((goal: any) => {
          const tiers = goal.tiers || [];
          const completed = goal.tiersCompleted || [];
          const claimed = goal.tiersClaimed || [];
          const rewardsReady = tiers.filter((t: any) => completed.includes(t.name) && !claimed.includes(t.name)).length;
          return (
            <View key={goal.id} style={styles.mission}>
              <Row title={goal.title} detail={goal.description} value={<Text style={styles.chip}>{rewardsReady > 0 ? `🎁 ${rewardsReady} Ready` : `${claimed.length}/${tiers.length} claimed`}</Text>} />
              {tiers.map((tier: any) => {
                const isCompleted = completed.includes(tier.name);
                const isClaimed = claimed.includes(tier.name);
                const canClaim = isCompleted && !isClaimed;
                const key = `${goal.id}:${tier.name}`;
                return (
                  <Row
                    key={tier.name}
                    style={styles.tierRow}
                    title={`${isClaimed ? '✅' : isCompleted ? '🎁' : '🔲'} ${tierEmoji[tier.name] || ''} ${tier.name}`}
                    value={canClaim ? undefined : isClaimed ? 'Claimed' : `${goal.playerProgress || 0}/${tier.threshold}`}
                    action={canClaim ? { label: claimingGoalKey === key ? '...' : 'Claim', onPress: () => handleClaimGoal(goal.id, tier.name), disabled: claimingGoalKey === key } : undefined}
                  />
                );
              })}
            </View>
          );
        })}
      </Panel>
    );
  };

  // ---- Epic commissions — brutal one-sided ladders that grant a hull ------
  const renderEpicGoals = () => {
    const epics = epicGoalsData || [];
    if (epics.length === 0) return null;
    const ready = epics.filter((g: any) => g.claimable).length;
    return (
      <Panel
        title="Epic Commissions"
        emoji="⚜️"
        value={ready > 0 ? `🎁 ${ready} ready` : `${epics.length}`}
        subtitle="Commissioned for the impossible. Complete a ladder to earn a hull nobody can buy — once per season."
        accent="attention"
        collapsible
        storageKey="missions.epic"
      >
        {epics.map((goal: any) => {
          const chip = goal.claimed ? '⚜️ Commissioned' : goal.claimable ? '🎁 Ready' : 'Epic';
          return (
            <View key={goal.id} style={styles.mission}>
              <Row title={goal.title} detail={goal.description} value={<Text style={[styles.chip, styles.chipEpic]}>{chip}</Text>} />
              {(goal.requirements || []).map((req: any, i: number) => (
                <View key={`${goal.id}-req-${i}`} style={styles.objective}>
                  <Text style={styles.objectiveText}>
                    {req.met ? '✅' : '🔲'} {req.label}
                  </Text>
                  <Text style={styles.progress}>
                    {req.target === 0
                      ? // Zero-target ("stay at zero") requirements: Math.min
                        // would render every bust count as "0/0" and hide a
                        // disqualification — name the state instead.
                        req.met
                        ? 'Clean'
                        : `Busted ×${req.current.toLocaleString()}`
                      : `${Math.min(req.current, req.target).toLocaleString()}/${req.target.toLocaleString()}`}
                  </Text>
                </View>
              ))}
              <Hint tone="attention">
                🚀 Commission: {goal.ship?.name ?? 'an epic hull'}
                {typeof goal.ship?.tier === 'number' ? ` · Tier ${goal.ship.tier}` : ''}
              </Hint>
              {/* #383: epics ascend with their owner — say what opens the next tier. */}
              {goal.ship?.nextTier ? (
                <Hint>Ascends to Tier {goal.ship.nextTier.tier} at {goal.ship.nextTier.unlock}</Hint>
              ) : typeof goal.ship?.tier === 'number' ? (
                <Hint>Fully ascended</Hint>
              ) : null}
              {goal.lost && <Hint>{goal.recommission?.usedThisSeason ? 'Lost — already re-commissioned once this season' : 'Lost in battle'}</Hint>}
              {goal.recommission?.available && (
                <ActionButton
                  label={claimingEpicId === goal.id ? 'Re-commissioning...' : `Re-commission — ${formatFee(goal.recommission.fee)} (once this season)`}
                  onPress={() => handleRecommissionEpic(goal.id)}
                  disabled={claimingEpicId === goal.id}
                />
              )}
              {goal.claimable && (
                <ActionButton label={claimingEpicId === goal.id ? 'Commissioning...' : `Claim ${goal.ship?.name ?? 'Commission'}`} onPress={() => handleClaimEpic(goal.id)} disabled={claimingEpicId === goal.id} />
              )}
            </View>
          );
        })}
      </Panel>
    );
  };

  const hasAnyContent = !!streakData || (eventsData || []).length > 0 || (goalsData || []).length > 0 || (epicGoalsData || []).length > 0;

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.TEAL} colors={[COLORS.TEAL]} />}
    >
      {/* Header Panel — the Daily Streak is its value (🔥 n). */}
      <Panel
        title="Missions"
        emoji="🎯"
        subtitle={streakSubtitle}
        value={streakData ? (canClaimMilestone ? '🎁 Reward Ready' : `🔥 ${streakCount}`) : undefined}
        accent={canClaimMilestone ? 'attention' : 'info'}
        collapsible={canClaimMilestone}
        storageKey="missions.streak"
      >
        {canClaimMilestone && nextMilestone ? (
          <ActionButton
            label={claimingMilestone === nextMilestone ? 'Claiming...' : `Claim ${nextMilestone}-Day Reward`}
            onPress={() => handleClaimStreak(nextMilestone)}
            disabled={claimingMilestone === nextMilestone}
          />
        ) : null}
      </Panel>

      {initialLoading ? (
        <LoadingState panels={3} />
      ) : !hasAnyContent ? (
        <Panel title="No missions yet" emoji="🎯" accent="none">
          <EmptyState text="Events, goals, and streak rewards show up here once a season is underway." />
        </Panel>
      ) : (
        // THROUGH the player's `missions` layout (3.0 E8, #514). The header
        // above is `missions.streak`, pinned at slot 0 — structural here.
        <LayoutPanels tab="missions" renderers={{ 'missions.events': renderEvents, 'missions.goals': renderGoals, 'missions.epic': renderEpicGoals }} />
      )}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: SPACING.LG, paddingBottom: SPACING.XXL },
  mission: { paddingBottom: SPACING.SM, marginBottom: SPACING.XS, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  chip: { ...TEXT.DIM, color: COLORS.TEAL, fontWeight: '600', marginLeft: SPACING.SM },
  chipEpic: { color: COLORS.GOLD },
  objective: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingLeft: 4, marginBottom: 2 },
  objectiveText: { ...TEXT.ROW_DETAIL, color: COLORS.TEXT_PRIMARY, flex: 1 },
  progress: { ...TEXT.ROW_DETAIL, marginLeft: SPACING.SM },
  tierRow: { paddingVertical: 3, paddingLeft: 4 },
});
