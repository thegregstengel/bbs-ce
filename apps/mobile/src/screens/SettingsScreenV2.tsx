import React, { useState } from 'react';
import Constants from 'expo-constants';
import { View, Text, ScrollView, StyleSheet, ImageBackground } from 'react-native';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import { SeasonManagementCard } from '../components/season/SeasonManagementCard';
import { GlossaryModal } from '../components/help/GlossaryModal';
import { CreditsModal } from '../components/help/CreditsModal';
import { DeleteAccountModal } from '../components/settings/DeleteAccountModal';
import { ProfilePanel } from '../components/settings/ProfilePanel';
import { DisplayPanel } from '../components/settings/DisplayPanel';
import { HelpPanel } from '../components/settings/HelpPanel';
import { AccountPanel } from '../components/settings/AccountPanel';
import { FeedbackPanel } from '../components/settings/FeedbackPanel';
import { DesignGalleryScreen } from './DesignGalleryScreen';
import { LayoutPanels } from '../contexts/UiLayoutContext';
import { COLORS, IS_DEV_SURFACE, SPACING, TEXT, withAlpha } from '../theme';

/**
 * SettingsScreen (3.0 E5) — a thin composer of addressable Panels, rendered
 * THROUGH the player's `settings` layout (3.0 E8, #514 — order + hidden by
 * key; Season / Display / Account are pinned, Profile is locked):
 *
 *   settings.season        SeasonManagementCard
 *   settings.profile       ProfilePanel
 *   settings.display       DisplayPanel  (hosts the Customize panels door)
 *   settings.help          HelpPanel
 *   settings.account       AccountPanel
 *   settings.feedback      FeedbackPanel
 *
 * Player Stats, Trophy Case and Communications (mail) moved to the Captain
 * page in 3.0 E6b (#512) — `screens/CaptainScreen.tsx`, opened from the
 * HeaderBar identity row, which also carries the unread-mail dot.
 *
 * The pages it opens: GlossaryModal (SubScreen), CreditsModal (BottomSheet),
 * DeleteAccountModal (BoundedModalCard, danger) and the dev-only gallery.
 */
export const SettingsScreen: React.FC = () => {
  const { user, signOut } = useAuth();
  const { toast } = useToast();
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [, setRefreshKey] = useState(0);
  const [glossaryVisible, setGlossaryVisible] = useState(false); // #1230 NPE-1
  const [creditsVisible, setCreditsVisible] = useState(false); // Credits + Trade Wars attribution
  const [deleteAccountVisible, setDeleteAccountVisible] = useState(false); // Play Store compliance (pg builds)
  // The visible captain name (season handle when there is one) — Feedback
  // signs its submissions with it, as it always did.
  const [displayName, setDisplayName] = useState(user?.displayName || 'Captain');

  return (
    <ImageBackground
      source={require('../../assets/backgrounds/settings.webp')}
      style={styles.backgroundImage}
      imageStyle={styles.backgroundImageStyle}
      resizeMode="cover"
    >
      <View style={styles.container}>
        <ScrollView style={styles.content} contentContainerStyle={styles.contentInner} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <Text style={styles.title}>Settings</Text>
            {/* A built-in account (self-hosted BBS) has a login name, not an email. */}
            <Text style={styles.subtitle}>{user?.email || (user?.loginName ? `Signed in as ${user.loginName}` : 'Not signed in')}</Text>
          </View>

          {/* The push-notifications section lived here until the push CLIENT
              was removed in v2.0.18 (docs/planning/worklist.md §2.3) — the
              toggles only edited dormant server-side preference rows. Restore
              it alongside the client re-wiring documented on
              `utilities.registerPush` in apps/game/src/routers/utilities.ts. */}
          <LayoutPanels
            tab="settings"
            renderers={{
              'settings.season': () => <SeasonManagementCard onRefresh={() => setRefreshKey(prev => prev + 1)} />,
              'settings.profile': () => <ProfilePanel onDisplayNameChange={setDisplayName} />,
              'settings.display': () => <DisplayPanel onOpenGallery={() => setGalleryOpen(true)} />,
              'settings.help': () => <HelpPanel onOpenGlossary={() => setGlossaryVisible(true)} onOpenCredits={() => setCreditsVisible(true)} />,
              'settings.account': () => <AccountPanel onDeleteAccount={() => setDeleteAccountVisible(true)} />,
              'settings.feedback': () => <FeedbackPanel playerName={displayName} />,
            }}
          />

          {/* App Info */}
          <View style={styles.footer}>
            <Text style={styles.footerText}>Big Bang Smugglers v{Constants.expoConfig?.version || '2.0.0'}</Text>
            <Text style={styles.footerText}>© 2024–2026 Protovision Games</Text>
          </View>
        </ScrollView>
      </View>
      {IS_DEV_SURFACE && <DesignGalleryScreen visible={galleryOpen} onClose={() => setGalleryOpen(false)} />}
      <GlossaryModal visible={glossaryVisible} onClose={() => setGlossaryVisible(false)} />
      <CreditsModal visible={creditsVisible} onClose={() => setCreditsVisible(false)} />
      <DeleteAccountModal
        visible={deleteAccountVisible}
        onClose={() => setDeleteAccountVisible(false)}
        onDeleted={async () => {
          setDeleteAccountVisible(false);
          toast.success('Account Deleted', 'Your account is gone. Safe travels, Captain.');
          try {
            await signOut();
          } catch {
            // The Auth user no longer exists — a failed local sign-out still
            // ends at the auth screen on next state change.
          }
        }}
      />
    </ImageBackground>
  );
};

const styles = StyleSheet.create({
  backgroundImage: {
    flex: 1,
  },
  backgroundImageStyle: {
    opacity: 0.75,
  },
  container: {
    flex: 1,
    backgroundColor: withAlpha(COLORS.BACKGROUND, 0.7),
  },
  content: {
    flex: 1,
  },
  contentInner: {
    padding: SPACING.LG,
  },
  header: {
    marginBottom: SPACING.XL,
    alignItems: 'center',
  },
  title: {
    ...TEXT.PAGE_TITLE,
    fontSize: 28,
  },
  subtitle: {
    ...TEXT.SECTION,
    fontSize: 14,
    marginTop: 4,
  },
  footer: {
    alignItems: 'center',
    paddingVertical: SPACING.XXL,
  },
  footerText: {
    ...TEXT.DIM,
    color: COLORS.TEXT_TERTIARY,
    fontSize: 12,
    marginBottom: 4,
  },
});
