import React, { useEffect, useState } from 'react';
import { useSetupPhase } from '../hooks/useSetupPhase';
import type { SetupPhase } from '../../services/setupStatus';
import { reloadSiteInfo } from '../../services/siteInfo';
import { LocalCaptainScreen } from './local/LocalCaptainScreen';
import { LocalResetPasswordScreen } from './local/LocalResetPasswordScreen';
import { LocalSignInScreen } from './local/LocalSignInScreen';
import { LocalSignUpScreen } from './local/LocalSignUpScreen';
import { SetupPendingScreen } from './local/SetupPendingScreen';
import { forgetAccountLimits } from './local/useAccountLimits';

/**
 * The built-in-accounts screens — WEB. (Native resolves
 * `LocalAccountScreens.tsx`, which renders nothing: a native client for a
 * self-hosted BBS does not exist.)
 *
 * App.tsx shows these instead of the Firebase welcome / sign-in / sign-up /
 * call-sign screens when the page's account system is `local`
 * (`authFacade.mode`). The Firebase screens are not touched.
 */

/**
 * While a set-up screen is showing, what the page learned earlier about this
 * BBS is about to go stale: its name (unset until the sysop names it) and
 * whether it takes sign-ups (not until it has an owner). When the screen
 * goes away — set-up moved on — both are asked again.
 */
function useRefreshAfterSetup(pending: boolean): void {
  useEffect(() => {
    if (!pending) return;
    return () => {
      forgetAccountLimits();
      reloadSiteInfo();
    };
  }, [pending]);
}

/** What the sign-in screen says after a reset code was redeemed. */
export const PASSWORD_CHANGED_FLASH = 'Password changed. Sign in with your new password.';

/** Nobody is signed in: sign in, create an account, or replace a forgotten password. */
export const LocalSignedOutScreens: React.FC = () => {
  const [screen, setScreen] = useState<'signIn' | 'signUp' | 'reset'>('signIn');
  // Carried between sign-in and the reset screen, both ways.
  const [loginName, setLoginName] = useState('');
  const [flash, setFlash] = useState<string | null>(null);
  // A self-hosted BBS nobody owns yet has no accounts to sign in to (and
  // takes no sign-ups): say what is going on instead of offering a form.
  const phase = useSetupPhase();
  useRefreshAfterSetup(phase === 'unclaimed');
  if (phase === 'unclaimed') return <SetupPendingScreen phase="unclaimed" />;
  if (screen === 'signUp') return <LocalSignUpScreen onSignIn={() => { setFlash(null); setScreen('signIn'); }} />;
  if (screen === 'reset') {
    return (
      <LocalResetPasswordScreen
        initialLoginName={loginName}
        // The server did not sign anyone in: back to sign-in, saying what
        // happened, with the login name already there.
        onDone={(name) => { setLoginName(name); setFlash(PASSWORD_CHANGED_FLASH); setScreen('signIn'); }}
        onCancel={() => { setFlash(null); setScreen('signIn'); }}
      />
    );
  }
  return (
    <LocalSignInScreen
      initialLoginName={loginName}
      flash={flash}
      onSignUp={() => { setFlash(null); setScreen('signUp'); }}
      onForgotPassword={(name) => { setLoginName(name); setFlash(null); setScreen('reset'); }}
    />
  );
};

/**
 * Signed in, but there is no galaxy to join yet (no season, or a large one
 * still being built) — shown by JoinSeasonScreen in place of "Choose Your
 * Galaxy" on a self-hosted BBS.
 */
export const LocalSetupPendingScreen: React.FC<{ phase: Exclude<SetupPhase, 'ready'>; onSignOut: () => void }> = ({ phase, onSignOut }) => {
  useRefreshAfterSetup(true);
  return <SetupPendingScreen phase={phase} onSignOut={onSignOut} />;
};

/** Signed in, but the account has no captain yet. */
export const LocalCaptainSetupScreen: React.FC = () => <LocalCaptainScreen />;
