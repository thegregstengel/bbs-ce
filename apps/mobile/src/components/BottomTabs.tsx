import React, { useEffect, useState } from 'react';
import { View, TouchableOpacity, Text, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { commsUnreadTotal, onCommsUnread } from '../../services/commsBadge';
import { COLORS, SPACING, TEXT } from '../theme';

interface Tab {
  id: string;
  label: string;
  icon: string;
}

interface BottomTabsProps {
  activeTab: string;
  onTabPress: (tabId: string) => void;
}

/** FOUR TABS FINAL (3.0 decision): Corps lives under Comms, the Captain page opens from the HeaderBar. */
const tabs: Tab[] = [
  { id: 'comms', label: 'Comms', icon: '📡' },
  { id: 'nav', label: 'Nav', icon: '🗺️' },
  { id: 'ship', label: 'Ship', icon: '🚀' },
  { id: 'settings', label: 'Settings', icon: '⚙️' },
];

/** The bottom-tab ids — App validates a remembered tab against these (#351). */
export const TAB_IDS: readonly string[] = tabs.map((t) => t.id);

export const BottomTabs: React.FC<BottomTabsProps> = ({ activeTab, onTabPress }) => {
  const insets = useSafeAreaInsets();
  // The unread admin-mail dot left the Settings tab with Mail itself (3.0 E6b):
  // it now sits beside the captain's name in the HeaderBar, which opens the page.
  // Comms tab dot: unread across Galaxy dispatches + corp chat (+ hails, leg 5).
  const [unreadComms, setUnreadComms] = useState(0);
  useEffect(() => onCommsUnread((u) => setUnreadComms(commsUnreadTotal(u))), []);

  return (
    <View style={[styles.container, { paddingBottom: insets.bottom }]}>
      {tabs.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <TouchableOpacity
            key={tab.id}
            style={[styles.tab, active && styles.activeTab]}
            onPress={() => onTabPress(tab.id)}
            accessibilityRole="button"
            accessibilityLabel={`${tab.label} tab`}
            accessibilityState={{ selected: active }}
          >
            <View>
              <Text style={styles.icon} accessibilityElementsHidden>{tab.icon}</Text>
              {tab.id === 'comms' && unreadComms > 0 && <View style={styles.badge} />}
            </View>
            <Text style={[styles.label, active && styles.activeLabel]}>{tab.label}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    backgroundColor: COLORS.SURFACE_DEEP,
    borderTopWidth: 1,
    borderTopColor: COLORS.BORDER,
    // paddingBottom handled dynamically with safe area
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 6,
    minHeight: 44,
    borderTopWidth: 2,
    borderTopColor: 'transparent',
  },
  activeTab: {
    borderTopColor: COLORS.TEAL,
    backgroundColor: COLORS.SURFACE,
  },
  icon: {
    fontSize: 20,
    marginBottom: 2,
  },
  label: {
    ...TEXT.DIM,
    fontSize: 12,
    fontWeight: '500',
  },
  activeLabel: {
    color: COLORS.TEAL,
    fontWeight: '600',
  },
  badge: {
    position: 'absolute',
    top: -2,
    right: -SPACING.SM,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: COLORS.RED,
    borderWidth: 1,
    borderColor: COLORS.SURFACE_DEEP,
  },
});
