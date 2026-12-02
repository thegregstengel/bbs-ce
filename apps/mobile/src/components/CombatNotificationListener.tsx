import React, { useEffect } from 'react';
import { authFacade } from '../../services/auth';
import { useGalaxy } from '../contexts/GalaxyContext';
import { useToast } from '../contexts/ToastContext';
import { subscribeLiveEvents } from '../../services/live';

/**
 * Global listener for combat notifications.
 * Shows toast only for INCOMING attacks (PvP where this player is the
 * defender). Player-initiated combat results are already displayed by the
 * CombatRecapModal, so we skip those to avoid a duplicate popup.
 */
export const CombatNotificationListener: React.FC = () => {
  const { currentGalaxy } = useGalaxy();
  const { toast } = useToast();

  useEffect(() => {
    const userId = authFacade.currentUser?.uid;

    if (!userId) return;
    if (!currentGalaxy?.galaxyId) return;

    // The defender's private CombatResolved rides the live
    // stream (attackerPlayerId present ⇒ incoming attack, not my own fight).
    return subscribeLiveEvents(
      (event) => {
      if (!event.private || event.eventType !== 'CombatResolved') return;
      const attackerHandle = event.payload?.attackerHandle;
      if (!event.payload?.attackerPlayerId) return; // my own combat — the recap modal covered it
      const lost = event.payload?.winner === 'attacker';
      toast.warning(
        '⚔️ Combat Alert',
        `${attackerHandle ?? 'An enemy captain'} attacked your ship${lost ? ' — you were defeated!' : ' — you fought them off!'}`
      );
      },
      undefined,
      { galaxyId: currentGalaxy.galaxyId }
    );
  }, [currentGalaxy?.galaxyId]);

  return null;
};
