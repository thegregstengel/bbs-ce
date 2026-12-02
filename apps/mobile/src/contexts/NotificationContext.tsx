/**
 * In-app notifications — the channel that INTERRUPTS.
 *
 * The only source is a deliberate admin broadcast (`player.broadcasts`):
 * the feed is where gameplay events go, mail is where operator letters go,
 * and neither of those may raise a toast. Toasts slide in once per notice
 * and dismiss to the server; modals queue critical-first and block until
 * the captain taps OK. Dismissal is per ACCOUNT server-side, so the local
 * `shownToastIds` set is only a same-session shortcut.
 */
import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { AppState, AppStateStatus, Linking, Platform } from 'react-native';
import { BROADCAST_UPDATE_URL } from '@bbs/domain';
import { useGalaxy } from './GalaxyContext';
import { useToast } from './ToastContext';
import { getActiveNotifications, dismissPlayerNotification } from '../../services/actions';
import { storeUrl } from '../constants/stores';

// Matches PlayerProfileContext's cadence — a broadcast is an operator notice
// with a lifetime measured in hours, not a live event worth a tight poll.
const POLL_INTERVAL_MS = 60_000; // Poll every 60 seconds

export interface InAppNotification {
  id: string;
  galaxyId: string;
  title: string;
  message: string;
  style: 'modal' | 'toast';
  priority: 'info' | 'warning' | 'critical';
  source: 'admin' | 'mission_engine';
  sourceId?: string;
  url?: string;
  urlLabel?: string;
  expiresAt?: any;
  createdAt: any;
  createdBy: string;
}

interface NotificationContextType {
  /** The current modal notification to display (null if none). */
  currentModal: InAppNotification | null;
  /** Dismiss the currently shown modal notification. */
  dismissModal: () => Promise<void>;
  /** Number of pending modal notifications in the queue. */
  pendingCount: number;
  /** Force a refresh of notifications from the server. */
  refresh: () => Promise<void>;
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

export const useNotifications = () => {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotifications must be used within a NotificationProvider');
  }
  return ctx;
};

export const NotificationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { currentGalaxy } = useGalaxy();
  const { toast } = useToast();
  const [modalQueue, setModalQueue] = useState<InAppNotification[]>([]);
  const [dismissing, setDismissing] = useState(false);
  const shownToastIds = useRef<Set<string>>(new Set());
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const galaxyId = currentGalaxy?.galaxyId;

  const fetchNotifications = useCallback(async () => {
    if (!galaxyId) return;

    try {
      const result = await getActiveNotifications();
      if (!result.ok) return;

      const notifications: InAppNotification[] = result.data?.notifications ?? [];

      // Show toast-style notifications as persistent (dismissed by user swipe/tap)
      const toasts = notifications.filter(n => n.style === 'toast');
      for (const t of toasts) {
        if (!shownToastIds.current.has(t.id)) {
          shownToastIds.current.add(t.id);
          const toastMethod = t.priority === 'critical' ? 'error'
            : t.priority === 'warning' ? 'warning'
            : 'info';
          // A broadcast url becomes the toast's action button. The update
          // sentinel gets the platform-smart behavior the old feed card had:
          // web reloads the bundle, native opens the store listing.
          const action = t.url
            ? {
                label: t.urlLabel ?? 'Open',
                onPress: () => {
                  if (t.url === BROADCAST_UPDATE_URL) {
                    if (Platform.OS === 'web' && typeof window !== 'undefined') window.location.reload();
                    else Linking.openURL(storeUrl()).catch(() => {});
                  } else {
                    Linking.openURL(t.url!).catch(() => {});
                  }
                },
              }
            : undefined;
          toast[toastMethod](t.title, t.message, {
            persistent: true,
            ...(action ? { action } : {}),
            onDismissCallback: () => {
              // Dismiss server-side when user explicitly dismisses
              dismissPlayerNotification({ notificationId: t.id }).catch(() => {});
            },
          });
        }
      }

      // Queue modal-style notifications (deduplicate against currently queued)
      const modals = notifications.filter(n => n.style === 'modal');
      setModalQueue(prev => {
        const existingIds = new Set(prev.map(m => m.id));
        const newModals = modals.filter(m => !existingIds.has(m.id));
        if (newModals.length === 0) return prev;
        // Priority sort: critical first, then warning, then info
        const priorityOrder = { critical: 0, warning: 1, info: 2 };
        return [...prev, ...newModals].sort(
          (a, b) => (priorityOrder[a.priority] ?? 2) - (priorityOrder[b.priority] ?? 2)
        );
      });
    } catch (err) {
      console.warn('Failed to fetch notifications:', err);
    }
  }, [galaxyId, toast]);

  // Poll on mount and at intervals
  useEffect(() => {
    if (!galaxyId) {
      setModalQueue([]);
      shownToastIds.current.clear();
      return;
    }

    // Initial fetch
    fetchNotifications();

    // Set up polling
    pollTimer.current = setInterval(fetchNotifications, POLL_INTERVAL_MS);

    return () => {
      if (pollTimer.current) {
        clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [galaxyId, fetchNotifications]);

  // Re-fetch when app returns to foreground
  useEffect(() => {
    const handleAppState = (nextState: AppStateStatus) => {
      if (nextState === 'active' && galaxyId) {
        fetchNotifications();
      }
    };

    const subscription = AppState.addEventListener('change', handleAppState);
    return () => subscription.remove();
  }, [galaxyId, fetchNotifications]);

  const currentModal = modalQueue.length > 0 ? modalQueue[0] : null;
  const pendingCount = modalQueue.length;

  const dismissModal = useCallback(async () => {
    if (!currentModal || !galaxyId || dismissing) return;
    setDismissing(true);
    try {
      await dismissPlayerNotification({ notificationId: currentModal.id });
    } catch (err) {
      console.warn('Failed to dismiss notification:', err);
    }
    setModalQueue(prev => prev.slice(1));
    setDismissing(false);
  }, [currentModal, galaxyId, dismissing]);

  return (
    <NotificationContext.Provider value={{ currentModal, dismissModal, pendingCount, refresh: fetchNotifications }}>
      {children}
    </NotificationContext.Provider>
  );
};
