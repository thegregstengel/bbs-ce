import React, { createContext, useContext, useEffect, useState } from 'react';
// No Firebase import here: the auth facade owns the account system, and on
// web it loads Firebase behind a dynamic import (services/auth/index.web.ts).
import { authFacade, type AuthUser } from '../../services/auth';
import { bootstrapAnywhere } from '../../services/screenData';
import { trpc } from '../../services/trpc';

interface AuthContextType {
  user: AuthUser | null;
  loading: boolean;
  needsGamerName: boolean;
  needsEmailVerification: boolean;
  signOut: () => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  completeOnboarding: () => Promise<void>;
  completeEmailVerification: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsGamerName, setNeedsGamerName] = useState(false);
  const [needsEmailVerification, setNeedsEmailVerification] = useState(false);

  useEffect(() => {
    const loadingTimeout = setTimeout(() => setLoading(false), 10000);

    const unsubscribe = authFacade.onChange(async (user) => {
      clearTimeout(loadingTimeout);
      setUser(user);

      // Built-in accounts (a self-hosted BBS; `authFacade.mode === 'local'`).
      // Its own branch, ahead of the Firebase one, which it never enters: a
      // local account has no email to verify and no Google profile, so the
      // provider checks below would wave it through with no captain at all.
      // In Firebase mode no user carries the 'local' provider and this block
      // is never taken.
      if (user && user.providerIds.includes('local')) {
        setNeedsEmailVerification(false);
        // Hold the loading screen while we find out whether a captain exists
        // — otherwise a brand-new account would flash the game shell first.
        setLoading(true);
        try {
          const me = await trpc.player.me.query();
          if (me.user) {
            // The account label follows the captain name from here on.
            if (me.user.displayName) await authFacade.updateDisplayName(me.user.displayName);
            setNeedsGamerName(false);
          } else {
            // Signed in, no captain: fresh from sign-up, or an account whose
            // captain was never created. LocalCaptainSetupScreen creates it
            // (and lets the player fix a refused name).
            setNeedsGamerName(true);
          }
        } catch (error) {
          // Could not ask. Let the player in rather than block on a guess; a
          // missing captain is still caught when they join a season
          // (joinSeasonAnywhere bootstraps the profile first).
          console.error('Error checking local account onboarding status:', error);
          setNeedsGamerName(false);
        }
        setLoading(false);
        return;
      }

      if (user) {
        try {
          const isEmailUser = user.providerIds.includes('password');

          // Gate: email/password users must verify before proceeding
          if (isEmailUser && !user.emailVerified) {
            setNeedsEmailVerification(true);
            setNeedsGamerName(false);
            setLoading(false);
            return;
          }
          setNeedsEmailVerification(false);

          const isGoogleUser = user.providerIds.includes('google.com');

          // Per-env builds have no Firestore — the pg users row IS the
          // profile record. me.user is null until player.bootstrap runs.
          const me = await trpc.player.me.query();
          const hasProfile = me.user !== null;

          // First-time Google users still choose a call sign; the setup
          // screen's completeOnboarding creates the pg row.
          setNeedsGamerName(isGoogleUser && !hasProfile);

          if (!hasProfile && isEmailUser) {
            // Backstop: the verification flow bootstraps, but a user who
            // verified elsewhere lands here first. The signup flow put the
            // chosen captain name on the Auth profile (updateProfile).
            const result = await bootstrapAnywhere(user.displayName || 'Player');
            if (!result.ok) {
              console.error('Failed to create player profile:', result.code, result.message);
            }
          }
        } catch (error) {
          console.error('Error checking user onboarding status:', error);
          setNeedsGamerName(false);
        }
      } else {
        setNeedsGamerName(false);
        setNeedsEmailVerification(false);
      }

      setLoading(false);
    });

    return () => { clearTimeout(loadingTimeout); unsubscribe(); };
  }, []);

  const handleSignOut = async () => {
    try {
      await authFacade.signOut();
    } catch (error) {
      console.error('Sign out error:', error);
      throw error;
    }
  };

  const signInWithGoogle = async () => {
    try {
      // The popup flow (GoogleAuthProvider + signInWithPopup) — its errors
      // arrive here unchanged, so the code check below still works.
      await authFacade.signInWithGoogle();
    } catch (error: any) {
      console.error('Google sign-in error:', error);
      if (error.code === 'auth/popup-closed-by-user') throw new Error('Sign in was cancelled');
      throw new Error('Google sign in failed. Please try again.');
    }
  };

  const completeEmailVerification = async () => {
    // reloadUser re-reads the signed-in account (null when nobody is).
    const currentUser = await authFacade.reloadUser();
    if (!currentUser) return;

    if (currentUser.emailVerified) {
      setNeedsEmailVerification(false);

      // Per-env builds: no Firestore — refresh the token so player.bootstrap
      // sees email_verified=true, then create the pg row (idempotent). The
      // captain name rides on the Auth profile (set at signup).
      await authFacade.getIdToken(true);
      const result = await bootstrapAnywhere(currentUser.displayName || 'Player');
      if (!result.ok) {
        console.error('Bootstrap after verification failed:', result.code, result.message);
      }
    }
  };

  const completeOnboarding = async () => {
    if (!user) return;

    // Per-env builds: no users-doc write — the idempotent player.bootstrap
    // upsert IS the onboarding record. A failure throws (like the legacy
    // setDoc would) so GamerNameSetupScreen shows its retry error.
    const gamerName = user.displayName || 'Player';
    const result = await bootstrapAnywhere(gamerName);
    if (!result.ok) {
      console.error('Failed to initialize player profile:', result.code, result.message);
      throw new Error(result.message || 'Failed to initialize player profile');
    }
    setNeedsGamerName(false);
  };

  return (
    <AuthContext.Provider value={{ user, loading, needsGamerName, needsEmailVerification, signOut: handleSignOut, signInWithGoogle, completeOnboarding, completeEmailVerification }}>
      {children}
    </AuthContext.Provider>
  );
};
