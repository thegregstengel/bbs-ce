import React, { useState, useEffect, useCallback, useRef } from 'react';
import { StyleSheet, View, Image, Platform } from 'react-native';
import { crashlytics } from './src/utils/crashlytics';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { AuthProvider, useAuth } from './src/contexts/AuthContext';
import { GalaxyProvider, useGalaxy } from './src/contexts/GalaxyContext';
import { PlayerProfileProvider, usePlayerProfile } from './src/contexts/PlayerProfileContext';
import { NavigationProvider } from './src/contexts/NavigationContext';
import { CombatProvider } from './src/contexts/CombatContext';
import { CorporationProvider } from './src/contexts/CorporationContext';
import { PortProvider } from './src/contexts/PortContext';
import { UiLayoutProvider } from './src/contexts/UiLayoutContext';
import { CustomizePanelsScreen } from './src/components/settings/CustomizePanelsScreen';
import { LoadingScreen } from './src/components/LoadingScreen';
import { ErrorBoundary } from './src/components/ErrorBoundary';
import { PlatformGate } from './src/components/PlatformGate';
import { HeaderBar } from './src/components/HeaderBar';
import { WelcomeScreen } from './src/screens/WelcomeScreen';
import { SignInScreen } from './src/screens/SignInScreen';
import { SignUpScreen } from './src/screens/SignUpScreen';
import { EmailVerificationScreen } from './src/screens/EmailVerificationScreen';
import { GamerNameSetupScreen } from './src/screens/GamerNameSetupScreen';
// Built-in accounts (self-hosted BBS, web only). On native this module is a
// placeholder and `authFacade.mode` is always 'firebase', so neither branch
// below is ever taken there.
import { LocalCaptainSetupScreen, LocalSignedOutScreens } from './src/screens/LocalAccountScreens';
import { authFacade } from './services/auth';
import { NavScreen } from './src/screens/NavScreen';
import { JoinSeasonScreen } from './src/screens/JoinSeasonScreen';
import { ShipScreen } from './src/screens/ShipScreen';
import { CommsScreen } from './src/screens/CommsScreen';
import { useKeyboardHeight } from './src/hooks/useKeyboardHeight';
import { SettingsScreen } from './src/screens/SettingsScreenV2';
import { BottomTabs, TAB_IDS } from './src/components/BottomTabs';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { FIRST_SESSION_TAB, LAST_TAB_KEY, initialTab } from './src/utils/firstHour';
import { SeasonEndedRecapModal } from './src/components/season/SeasonEndedRecapModal';
import { CombatNotificationListener } from './src/components/CombatNotificationListener';
import { NotificationProvider } from './src/contexts/NotificationContext';
import { NotificationModal } from './src/components/NotificationModal';
import { NetworkProvider } from './src/contexts/NetworkContext';
import { CutsceneProvider, playCutsceneGlobal } from './src/contexts/CutsceneContext';
import { OfflineBanner } from './src/components/OfflineBanner';
import { ToastProvider, useToast } from './src/contexts/ToastContext';
import { refreshUnreadMail } from './services/mailBadge';
import { refreshCommsUnread } from './services/commsBadge';
import { refreshBlocks } from './services/hails';
import { StatusBanner } from './src/components/ui';
import { COLORS, SPACING } from './src/theme';

type AuthScreen = 'welcome' | 'signIn' | 'signUp';

// Preload background images on app start so they're cached before screens mount
const BACKGROUND_IMAGES = [
  require('./assets/backgrounds/map-room.webp'),
  require('./assets/backgrounds/ship.webp'),
  require('./assets/backgrounds/feed.webp'),
  require('./assets/backgrounds/settings.webp'),
  // Cut-scene art (issue #825) — prefetched to prevent white-flash on first scene
  require('./assets/backgrounds/space-port.webp'),
  require('./assets/backgrounds/battlestation.webp'),
  // Milestone cut-scene art (issue #828)
  require('./assets/backgrounds/missions.webp'),
  require('./assets/backgrounds/corp.webp'),
  // Real cut-scene art (issue #826) — 19 dedicated assets
  require('./assets/cutscenes/warp.webp'),
  require('./assets/cutscenes/wormhole.webp'),
  require('./assets/cutscenes/wormhole-unstable.webp'),
  require('./assets/cutscenes/blackhole.webp'),
  require('./assets/cutscenes/combat-victory.webp'),
  require('./assets/cutscenes/combat-loss.webp'),
  require('./assets/cutscenes/level-up.webp'),
  require('./assets/cutscenes/planet-entry.webp'),
  require('./assets/cutscenes/season-end.webp'),
  require('./assets/cutscenes/new-season.webp'),
  require('./assets/cutscenes/federation-starport.webp'),
  require('./assets/cutscenes/bank.webp'),
  require('./assets/cutscenes/trade-depot.webp'),
  require('./assets/cutscenes/shipyard.webp'),
  require('./assets/cutscenes/ship-sales.webp'),
  require('./assets/cutscenes/tech-hub.webp'),
  require('./assets/cutscenes/tavern.webp'),
  require('./assets/cutscenes/blackmarket.webp'),
  require('./assets/cutscenes/contract-office.webp'),
  require('./assets/cutscenes/battlestation.webp'),
  require('./assets/cutscenes/corp.webp'),
];

const AuthenticatedApp: React.FC = () => {
  // #351: a first session opens on Nav (it used to open on Comms — a brand-new
  // captain's first screen was a chat feed); a returning captain gets their
  // last tab back. No screen mounts until the remembered tab is read (the
  // visited set starts empty), so the wrong screen never loads and flashes;
  // the hydrated flag forces the render when the stored tab equals the default.
  const [activeTab, setActiveTab] = useState(FIRST_SESSION_TAB);
  const [, setTabHydrated] = useState(false);
  // Keyboard open → hide the tab bar and lift the screen area by the
  // keyboard's height (see useKeyboardHeight for why this replaced the
  // KeyboardAvoidingView). Android's height excludes the nav bar, which the
  // hidden tab bar no longer pads, so add it back; iOS's already includes it.
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
  const keyboardOpen = keyboardHeight > 0;
  const keyboardPad = keyboardOpen ? keyboardHeight + (Platform.OS === 'android' ? insets.bottom : 0) : 0;

  // Mail badge: poll unread admin mail on mount + every 5 minutes; the
  // Communications card keeps it exact while Settings is open.
  useEffect(() => {
    void refreshUnreadMail();
    void refreshCommsUnread();
    void refreshBlocks();
    const interval = setInterval(() => {
      void refreshUnreadMail();
      void refreshCommsUnread();
    }, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, []);
  const { playerProfile, refreshProfile } = usePlayerProfile();
  const {
    pendingRecapSeasonId,
    clearPendingRecap,
    currentGalaxy,
    refreshCurrentGalaxy,
    showGalaxySelection,
    setShowGalaxySelection,
  } = useGalaxy();

  // Track which tabs have been visited so we mount them lazily but keep them alive
  const visitedTabs = useRef<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(LAST_TAB_KEY)
      .catch(() => null)
      .then((stored) => {
        if (!alive) return;
        const tab = initialTab(stored, TAB_IDS);
        visitedTabs.current.add(tab);
        setActiveTab(tab);
        setTabHydrated(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Season-end cut-scene (issue #828): play before the recap modal mounts.
  // AuthenticatedApp renders CutsceneProvider itself, so use the global hatch.
  const [seasonRecapReady, setSeasonRecapReady] = useState(false);
  useEffect(() => {
    if (pendingRecapSeasonId) {
      playCutsceneGlobal('season-end').then(
        () => setSeasonRecapReady(true),
        () => setSeasonRecapReady(true),
      );
    } else {
      setSeasonRecapReady(false);
    }
  }, [pendingRecapSeasonId]);

  // Season-start cut-scene (issue #826): fire only on an IN-SESSION galaxy
  // transition (old active galaxy → new active galaxy). The ref starts null so
  // the first observation only records the current galaxy and never plays a
  // scene — this guarantees it never fires on cold start or mid-season for an
  // existing player. GalaxyContext exposes currentGalaxy (galaxyId + status);
  // a new season is a new galaxyId, so we key on that.
  const prevActiveSeasonIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (currentGalaxy?.status === 'active' && currentGalaxy.galaxyId) {
      if (
        prevActiveSeasonIdRef.current !== null &&
        prevActiveSeasonIdRef.current !== currentGalaxy.galaxyId
      ) {
        playCutsceneGlobal('season-start').catch(() => {});
      }
      prevActiveSeasonIdRef.current = currentGalaxy.galaxyId;
    }
  }, [currentGalaxy]);

  const handleSetActiveTab = useCallback((tabId: string) => {
    visitedTabs.current.add(tabId);
    setActiveTab(tabId);
    AsyncStorage.setItem(LAST_TAB_KEY, tabId).catch(() => {});
  }, []);

  // Preload background images on first mount (native only — resolveAssetSource not available on web)
  useEffect(() => {
    if (Platform.OS === 'web') return;
    BACKGROUND_IMAGES.forEach(img => {
      const resolved = Image.resolveAssetSource(img);
      if (resolved?.uri) {
        Image.prefetch(resolved.uri).catch(() => {});
      }
    });
  }, []);

  // Get region display for HeaderBar based on current screen
  const getRegionDisplay = () => {
    if (activeTab === 'nav' && playerProfile?.region) {
      return playerProfile.region;
    }
    return playerProfile?.region || 'Loading...';
  };

  const handleNavigateToTab = useCallback((tabId: string) => {
    handleSetActiveTab(tabId);
  }, [handleSetActiveTab]);

  // Keep-alive tab rendering: mount on first visit, hide when inactive
  const isTabVisible = (tabId: string) => activeTab === tabId;
  const hasVisited = (tabId: string) => visitedTabs.current.has(tabId);

  // First-run join flow: after a successful join, drop straight into the
  // game — pull the fresh enrollment and profile so the header/tabs hydrate.
  const handleSeasonJoined = useCallback(() => {
    // A fresh join IS a first session in that galaxy: start on Nav (#351).
    handleSetActiveTab(FIRST_SESSION_TAB);
    setShowGalaxySelection(false);
    void refreshCurrentGalaxy();
    void refreshProfile();
  }, [handleSetActiveTab, setShowGalaxySelection, refreshCurrentGalaxy, refreshProfile]);

  // Authenticated but not enrolled in any season (pg first run): the tab
  // shell would render empty — show the join surface instead. A pending
  // season-end recap takes precedence; the surface appears once dismissed.
  if (showGalaxySelection && !pendingRecapSeasonId) {
    return <JoinSeasonScreen onSeasonJoined={handleSeasonJoined} />;
  }

  return (
    <>
      <NavigationProvider navigateToTab={handleNavigateToTab}>
        <NotificationProvider>
        {/* Cut-scene overlay mounts above the tab stack, below root modals (issue #825) */}
        <CutsceneProvider>
        {/* Global combat notification listener - always active */}
        <CombatNotificationListener />
        
        {/* left/right: a landscape cutout or side nav bar (#458). The bottom
            inset is BottomTabs' job. Status-bar icon style is set once in
            app.config.ts (androidStatusBar), not by a <StatusBar>. */}
        <SafeAreaView style={[styles.container, keyboardOpen && { paddingBottom: keyboardPad }]} edges={['top', 'left', 'right']}>

          {/* Persistent HeaderBar Card */}
          {playerProfile && (
            <HeaderBar
              region={getRegionDisplay()}
              turns={playerProfile.turnsRemaining || 0}
              credits={playerProfile.credits || 0}
              bankCredits={playerProfile.bankCredits || 0}
              level={playerProfile.level}
              xp={playerProfile.xp}
              alignment={playerProfile.alignmentScore}
              rankTitle={playerProfile.identity?.rankTitle}
              paragon={playerProfile.identity?.paragon.rank}
              displayName={playerProfile.displayName}
              nextReset={playerProfile.nextReset}
              maxTurns={playerProfile.maxDaily}
              turnRegenMode={playerProfile.turnRegenMode}
              turnsPerCycle={playerProfile.turnsPerCycle}
              shipName={playerProfile.ship?.name}
              sectorNumber={playerProfile.sectorNumber}
              shields={playerProfile.ship?.shields}
              maxShields={playerProfile.ship?.maxShields}
              hull={playerProfile.ship?.hull}
              maxHull={playerProfile.ship?.maxHull}
            />
          )}

          {/* Season ended read-only banner — pinned under the strip (3.0: StatusBanner attention). */}
          {currentGalaxy?.status === 'ended' && (
            <StatusBanner
              accent="attention"
              emoji="📜"
              title="Season has ended — read-only mode"
              style={styles.seasonEndedBanner}
            />
          )}

          {/* ONE container for every tab screen. When the keyboard is open the
              SafeAreaView pads its bottom by the keyboard height, this area
              shrinks, and the screens' own ScrollViews bring the focused
              input into view. Modals live outside this tree and wrap themselves. */}
          <View style={styles.content}>
            {/* Keep-alive screens: mount lazily on first visit, hide with display:none when inactive */}
            {hasVisited('comms') && (
              <View style={[styles.screenContainer, { display: isTabVisible('comms') ? 'flex' : 'none' }]}>
                <CommsScreen isVisible={isTabVisible('comms')} />
              </View>
            )}
            {hasVisited('nav') && (
              <View style={[styles.screenContainer, { display: isTabVisible('nav') ? 'flex' : 'none' }]}>
                <NavScreen />
              </View>
            )}
            {hasVisited('ship') && (
              <View style={[styles.screenContainer, { display: isTabVisible('ship') ? 'flex' : 'none' }]}>
                <ShipScreen isVisible={isTabVisible('ship')} />
              </View>
            )}
            {hasVisited('settings') && (
              <View style={[styles.screenContainer, { display: isTabVisible('settings') ? 'flex' : 'none' }]}>
                <SettingsScreen />
              </View>
            )}
          </View>

          {/* Hidden, not unmounted, while typing — keeps its badge subscriptions. */}
          <View style={keyboardOpen ? styles.hidden : undefined}>
            <BottomTabs
              activeTab={activeTab}
              onTabPress={handleSetActiveTab}
            />
          </View>
        </SafeAreaView>
        {/* In-app notification modal (PRO-347) */}
        <NotificationModal />
        {/* Settings › Display › Customize panels — ONE host, opened by the
            Display row or any long-pressed panel (3.0 E8, #514). */}
        <CustomizePanelsScreen />
        </CutsceneProvider>
        </NotificationProvider>
      </NavigationProvider>

      {/* Season Ended recap modal — gated behind the season-end cut-scene */}
      {!!pendingRecapSeasonId && seasonRecapReady && (
        <SeasonEndedRecapModal
          seasonId={pendingRecapSeasonId}
          visible={true}
          onDismiss={() => {
            clearPendingRecap();
            refreshCurrentGalaxy();
          }}
        />
      )}
    </>
  );
};

const UnauthenticatedApp: React.FC = () => {
  const [currentScreen, setCurrentScreen] = useState<AuthScreen>('welcome');
  const { signInWithGoogle } = useAuth();
  const { toast } = useToast();

  const handleGoogleSignIn = async () => {
    try {
      await signInWithGoogle();
    } catch (error: any) {
      toast.error('Sign In Error', error.message || 'Failed to sign in with Google');
    }
  };

  switch (currentScreen) {
    case 'welcome':
      return (
        <WelcomeScreen
          onSignIn={() => setCurrentScreen('signIn')}
          onSignUp={() => setCurrentScreen('signUp')}
        />
      );
    case 'signIn':
      return (
        <SignInScreen
          onBack={() => setCurrentScreen('welcome')}
          onSignUp={() => setCurrentScreen('signUp')}
          onGoogleSignIn={handleGoogleSignIn}
        />
      );
    case 'signUp':
      return (
        <SignUpScreen
          onBack={() => setCurrentScreen('welcome')}
          onSignIn={() => setCurrentScreen('signIn')}
          onGoogleSignIn={handleGoogleSignIn}
        />
      );
    default:
      return (
        <WelcomeScreen
          onSignIn={() => setCurrentScreen('signIn')}
          onSignUp={() => setCurrentScreen('signUp')}
        />
      );
  }
};

const AppContent: React.FC = () => {
  const { user, loading, needsGamerName, needsEmailVerification, completeEmailVerification } = useAuth();
  // Identify user in Crashlytics for crash attribution
  useEffect(() => {
    if (user?.uid) {
      crashlytics().setUserId(user.uid).catch(() => {});
      crashlytics().setAttribute('hasUser', 'true').catch(() => {});
    } else {
      crashlytics().setUserId('').catch(() => {});
    }
  }, [user?.uid]);

  // Push-token registration used to live here. It was removed on 2026-08-15
  // along with src/utils/pushNotifications.ts — see the note on
  // `utilities.registerPush` in apps/game/src/routers/utilities.ts for what
  // re-wiring involves. The server half is intact and inert.

  console.log('AppContent render:', {
    hasUser: !!user,
    loading,
    needsGamerName
  });

  if (loading) {
    return <LoadingScreen />;
  }

  if (!user) {
    return authFacade.mode === 'local' ? <LocalSignedOutScreens /> : <UnauthenticatedApp />;
  }

  // Everything an authenticated player can see sits behind the platform
  // safety rails (gap inventory #16/#17): a maintenance wall shows the
  // operator's message instead of raw tRPC errors, and a client below the
  // configured minimum gets the update screen instead of failing opaquely
  // against a contract that moved. PlatformGate fails open — see its header.
  return (
    <PlatformGate>
      {needsEmailVerification ? (
        <EmailVerificationScreen onVerified={completeEmailVerification} />
      ) : needsGamerName ? (
        authFacade.mode === 'local' ? <LocalCaptainSetupScreen /> : <GamerNameSetupScreen onComplete={() => {}} />
      ) : (
        <GalaxyProvider>
          <PlayerProfileProvider>
            {/* 3.0 E8: the panel layout (account-level, server wins) — above
                every tab screen AND the Captain / Settings modals. */}
            <UiLayoutProvider>
              <CorporationProvider>
                <CombatProvider>
                  <PortProvider>
                    <AuthenticatedApp />
                  </PortProvider>
                </CombatProvider>
              </CorporationProvider>
            </UiLayoutProvider>
          </PlayerProfileProvider>
        </GalaxyProvider>
      )}
    </PlatformGate>
  );
};

export default function App() {
  return (
    <View style={Platform.OS === 'web' ? styles.webShell : { flex: 1 }}>
      <View style={Platform.OS === 'web' ? styles.webFrame : { flex: 1 }}>
    <ErrorBoundary>
    <SafeAreaProvider>
      <NetworkProvider>
        <ToastProvider>
          <OfflineBanner />
          <AuthProvider>
            <AppContent />
          </AuthProvider>
        </ToastProvider>
      </NetworkProvider>
    </SafeAreaProvider>
    </ErrorBoundary>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  webShell: {
    flex: 1,
    backgroundColor: COLORS.SCRIM_HEAVY,
    alignItems: 'center',
    justifyContent: 'center',
  },
  webFrame: {
    width: '100%',
    maxWidth: 480,
    flex: 1,
    shadowColor: COLORS.BACKGROUND,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.8,
    shadowRadius: 40,
    overflow: 'hidden',
  },
  container: {
    flex: 1,
    backgroundColor: COLORS.BACKGROUND,
  },
  content: {
    flex: 1,
  },
  hidden: {
    display: 'none',
  },
  screenContainer: {
    ...StyleSheet.absoluteFillObject,
  },
  seasonEndedBanner: {
    marginHorizontal: SPACING.LG,
  },
});
