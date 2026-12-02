import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { abandonMission, acceptMission } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { authFacade } from '../../../services/auth';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { Button, EmptyState, LoadingState, Note, Panel, Row, StatusBanner } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';

// Helper to format reputation (it's an object like {neutral: 10})
const formatReputation = (rep: any) => {
  if (!rep || typeof rep !== 'object') return null;
  const entries = Object.entries(rep);
  if (entries.length === 0) return null;
  const [faction, value] = entries[0];
  return `+${value} ${faction.charAt(0).toUpperCase() + faction.slice(1)} Rep`;
};

/**
 * Missions page body (3.0 E4; the "Contracts" place, relabelled Missions).
 * Active (open, `missions.active`) + Available (open, `missions.available`)
 * Panels; the daily / event / already-claimed strips → StatusBanner.
 * acceptMission (+ the #828 cut-scene) and abandonMission (#1238 smart
 * warning, legacy only) are unchanged.
 */
export const MissionsPage: React.FC<{
  missionsData: any | null;
  loading: boolean;
  reload: () => Promise<void>;
  playCutscene: (key: 'mission-accept') => Promise<void>;
}> = ({ missionsData, loading, reload, playCutscene }) => {
  const { toast, confirm } = useToast();
  const [missionProcessing, setMissionProcessing] = useState(false);

  const handleAcceptMission = (mission: any) => {
    if (!missionsData?.canAcceptMore) {
      toast.warning('Mission Limit', 'You already have an active mission. Complete or abandon it first.');
      return;
    }
    confirm({
      title: 'Accept Mission',
      message: `${mission.title}\n\n${mission.description}\n\nRewards:\n• ${mission.rewards.credits.toLocaleString()} credits\n• ${mission.rewards.xp} XP`,
      confirmText: 'Accept',
      onConfirm: async () => {
        setMissionProcessing(true);
        try {
          const response = await acceptMission({ missionId: mission.id });
          if (response.ok) {
            // Milestone cut-scene (issue #828)
            await playCutscene('mission-accept');
            await reload();
            toast.success('Mission Accepted!', `You've accepted: ${mission.title}`);
          } else {
            toast.error('Failed to Accept', response.message || 'Unable to accept mission.');
          }
        } catch (err) {
          console.error('Accept mission error:', err);
          toast.error('Failed to Accept', 'Unable to accept mission. Please try again.');
        } finally {
          setMissionProcessing(false);
        }
      },
    });
  };

  const handleAbandonMission = (mission: any) => {
    // Smart warning (#1238): abandoning a mission with progress discards that
    // progress irreversibly — surface it so it isn't a foot-gun.
    const current = mission?.progress?.current ?? 0;
    const target = mission?.progress?.target ?? 0;
    const hasProgress = current > 0;
    const progressWarning = hasProgress ? `\n\nYou have completed ${current}/${target} — this progress will be lost and cannot be recovered.` : '';
    confirm({
      title: 'Abandon Mission',
      message: `Are you sure you want to abandon "${mission.title}"?${progressWarning}\n\nYou will not receive any rewards and cannot accept it again.`,
      confirmText: hasProgress ? 'Abandon Anyway' : 'Abandon',
      destructive: true,
      onConfirm: async () => {
        setMissionProcessing(true);
        try {
          const response = await abandonMission({ missionId: mission.id });
          if (response.ok) {
            await reload();
            toast.info('Mission Abandoned', `You've abandoned: ${mission.title}`);
          } else {
            toast.error('Failed to Abandon', response.message || 'Unable to abandon mission.');
          }
        } catch (err) {
          console.error('Abandon mission error:', err);
          toast.error('Failed to Abandon', 'Unable to abandon mission. Please try again.');
        } finally {
          setMissionProcessing(false);
        }
      },
    });
  };

  if (loading) return <LoadingState panels={2} />;
  if (!missionsData) {
    return (
      <Panel title="No Missions Available" emoji="⚠️" accent="attention">
        <EmptyState text="Unable to load missions. Try again later." />
      </Panel>
    );
  }

  const { available, active, canAcceptMore } = missionsData;
  const rewards = (m: any) => (
    <View style={styles.rewards}>
      <Text style={styles.reward}>💰 {m.rewards.credits.toLocaleString()} cr</Text>
      <Text style={styles.reward}>⭐ {m.rewards.xp} XP</Text>
      {formatReputation(m.rewards.reputation) && <Text style={styles.reward}>{formatReputation(m.rewards.reputation)}</Text>}
    </View>
  );

  // Both Panels render THROUGH the player's `starport` layout (3.0 E8, #514).
  return (
    <LayoutPanels
      tab="starport"
      renderers={{
        'missions.active': () => active && active.length > 0 ? (
        <Panel title="Active Missions" emoji="🎯" value={`${active.length}`} subtitle={isPg() ? 'The live event board • Progress tracks automatically' : "Missions you've accepted • Complete objectives to earn rewards"} collapsible storageKey="missions.active">
          {active.map((mission: any) => (
            <View key={mission.id} style={styles.mission}>
              <Row title={mission.title} detail={mission.description} value={mission.faction} />
              {mission.objectives?.length > 0 && mission.objectives.map((obj: any, idx: number) => (
                <Note key={idx}>{obj.completed ? '✅' : '⭕'} {obj.description}</Note>
              ))}
              {rewards(mission)}
              {!isPg() && <Button tone="danger" label={missionProcessing ? 'Processing...' : 'Abandon Mission'} onPress={() => handleAbandonMission(mission)} disabled={missionProcessing} />}
            </View>
          ))}
        </Panel>
        ) : null,
        'missions.available': () => (
      <Panel title="Available Missions" emoji="📋" value={`${available?.length ?? 0}`} collapsible storageKey="missions.available">
        {!canAcceptMore && <StatusBanner accent="attention" emoji="⚠️" title="Complete or abandon your active mission to accept new ones" />}
        {available && available.length > 0 ? (
          available.map((mission: any) => {
            const isDailyAlreadyClaimed = mission.category === 'daily' && mission.claimedBy?.includes?.(authFacade.currentUser?.uid);
            // Backend writes MissionCategory.SPECIAL_EVENT === 'special_event' (#1048);
            // the old 'event' check never matched, so the EVENT badge/countdown was dead.
            const isEvent = mission.category === 'special_event';
            const eventEndTime = isEvent && mission.endTime ? new Date(mission.endTime) : null;
            const eventTimeLeft = eventEndTime ? Math.max(0, eventEndTime.getTime() - Date.now()) : 0;
            const eventHoursLeft = Math.floor(eventTimeLeft / 3600000);
            const eventMinsLeft = Math.floor((eventTimeLeft % 3600000) / 60000);
            return (
              <View key={mission.id} style={styles.mission}>
                <Row
                  pill={mission.category === 'daily' ? 'DAILY' : isEvent ? 'EVENT' : undefined}
                  pillTone={isEvent ? 'purple' : 'gold'}
                  title={mission.title}
                  detail={mission.description}
                  value={mission.faction}
                />
                {isDailyAlreadyClaimed && <StatusBanner accent="info" title="Already claimed today" />}
                {mission.category === 'daily' && !isDailyAlreadyClaimed && <StatusBanner accent="attention" title="Claim available" />}
                {isEvent && eventEndTime && <StatusBanner accent="legend" emoji="⏳" title={`Ends in ${eventHoursLeft > 0 ? `${eventHoursLeft}h ` : ''}${eventMinsLeft}m`} />}
                {mission.objectives?.length > 0 && (
                  <>
                    <Note tone="body">Objectives:</Note>
                    {mission.objectives.slice(0, 3).map((obj: any, idx: number) => (
                      <Note key={idx}>• {obj.description}</Note>
                    ))}
                  </>
                )}
                {rewards(mission)}
                <Button
                  label={missionProcessing ? 'Processing...' : isDailyAlreadyClaimed ? 'Already Claimed' : 'Accept Mission'}
                  onPress={() => handleAcceptMission(mission)}
                  disabled={!canAcceptMore || missionProcessing || isDailyAlreadyClaimed}
                />
              </View>
            );
          })
        ) : (
          <EmptyState text="No missions currently available. Check back later!" />
        )}
      </Panel>
        ),
      }}
    />
  );
};

const styles = StyleSheet.create({
  mission: { paddingBottom: SPACING.MD, marginBottom: SPACING.SM, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  rewards: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.MD, marginTop: 6 },
  reward: { ...TEXT.ROW_TITLE, color: COLORS.GOLD },
});
