import type { ToastMethods } from '../components/toast/toast-types';
import { playCutsceneGlobal } from '../contexts/CutsceneContext';

interface MissionNotifications {
  completedObjectives: Array<{
    missionTitle: string;
    objectiveDescription: string;
    missionId: string;
    objectiveId: string;
  }>;
  completedMissions: Array<{
    missionId: string;
    missionTitle: string;
    rewards: any;
    allObjectives: any[];
  }>;
}

export const handleMissionNotifications = (
  notifications: MissionNotifications | undefined,
  toast?: ToastMethods,
) => {
  if (!notifications) return;

  const { completedObjectives = [], completedMissions = [] } = notifications;

  // Mission-complete cut-scene (issue #828): one scene per batch, fire-and-forget.
  // Missions complete server-side, so this util is the single frontend choke point.
  if (completedMissions.length > 0) {
    void playCutsceneGlobal('mission-complete');
  }

  completedObjectives.forEach((objective, index) => {
    setTimeout(() => {
      if (toast) {
        toast.event(
          '🎯 Objective Complete!',
          `${objective.missionTitle} — ✓ ${objective.objectiveDescription}`,
        );
      }
    }, index * 500);
  });

  completedMissions.forEach((mission, index) => {
    setTimeout(() => {
      let message = `"${mission.missionTitle}"\n`;

      if (mission.rewards.credits) {
        message += `💰 ${mission.rewards.credits.toLocaleString()} cr`;
      }
      if (mission.rewards.xp) {
        message += `  ⭐ ${mission.rewards.xp} XP`;
      }

      if (toast) {
        toast.event('🎉 Mission Complete!', message.trim());
      }
    }, (completedObjectives.length + index) * 500);
  });
};
