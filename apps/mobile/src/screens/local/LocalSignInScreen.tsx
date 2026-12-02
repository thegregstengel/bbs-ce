import React, { useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { authFacade } from '../../../services/auth';
import { sessionEndedNotice } from '../../../services/auth/sessionEndedNotice';
import { Button, Field, StatusBanner } from '../../components/ui';
import { useSiteInfo } from '../../hooks/useSiteInfo';
import { cooldownAfter, isWrongCredentials, LOCKOUT_HINT, shouldShowLockoutHint, signInErrorText } from './formErrors';
import { LabelledField, LocalAuthShell, localFormStyles as form } from './LocalAuthShell';
import { useAccountLimits } from './useAccountLimits';
import { useCooldown } from './useCooldown';

/**
 * Wrong sign-ins in a row in this tab. Kept outside the component so that a
 * detour to the reset-code screen and back does not forget them. A count,
 * nothing about any account.
 */
let wrongInARow = 0;

/**
 * Sign in to a self-hosted BBS: login name + password. No email, no Google,
 * no reset email — a forgotten password is replaced with a one-time code
 * from the sysop (`onForgotPassword`).
 *
 * Nothing is checked before asking, on purpose: a login name or password
 * that could never have been valid gets the same answer, from the server, as
 * any other wrong one ("Wrong login name or password.").
 *
 * Above the form, when it applies:
 *   - `flash`: what just happened on another screen ("Password changed…");
 *   - "You have been signed out…": the server ended a session this page was
 *     holding (services/auth/sessionEndedNotice.ts).
 */
export const LocalSignInScreen: React.FC<{
  onSignUp: () => void;
  onForgotPassword: (loginName: string) => void;
  /** Pre-fills the login name (after a reset code was redeemed for it). */
  initialLoginName?: string;
  flash?: string | null;
}> = ({ onSignUp, onForgotPassword, initialLoginName, flash }) => {
  const limits = useAccountLimits();
  const motd = useSiteInfo().motd;
  const [loginName, setLoginName] = useState(initialLoginName ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState(false);
  const { coolingDown, start: startCooldown } = useCooldown();
  // Read once: it stays on screen while the player types, and is cleared for
  // good when somebody signs in (localWebAuth.ts).
  const [signedOutNotice] = useState(() => sessionEndedNotice());

  const submit = async () => {
    if (busy || coolingDown) return;
    if (loginName.trim().length === 0 || password.length === 0) {
      setError('Enter your login name and password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await authFacade.signInWithPassword(loginName, password);
      wrongInARow = 0;
      // The auth state change swaps this screen out.
    } catch (err) {
      if (isWrongCredentials(err)) wrongInARow += 1;
      setError(signInErrorText(err));
      // The server never says "locked" (a locked account answers like a wrong
      // password). After a few failures in a row, say what may be going on.
      setHint(isWrongCredentials(err) && shouldShowLockoutHint(wrongInARow));
      startCooldown(cooldownAfter(err));
      setBusy(false);
    }
  };

  return (
    <LocalAuthShell title="Welcome back, Captain" subtitle="Sign in to continue your journey.">
      {flash ? <StatusBanner accent="economy" emoji="✅" title={flash} style={form.banner} testID="sign-in-flash" /> : null}
      {!flash && signedOutNotice ? (
        <StatusBanner accent="attention" emoji="🔒" title={signedOutNotice} style={form.banner} testID="signed-out-notice" />
      ) : null}
      {/* The sysop's message of the day, when there is one (`site.info`). */}
      {motd ? <StatusBanner accent="info" emoji="📣" title="From the sysop" detail={motd} style={form.banner} testID="site-motd" /> : null}
      <LabelledField label="Login name">
        <Field
          style={form.field}
          value={loginName}
          onChangeText={(text) => { setLoginName(text); setError(null); }}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="username"
          maxLength={64}
          editable={!busy}
          onSubmitEditing={submit}
          accessibilityLabel="Login name"
        />
      </LabelledField>
      <LabelledField label="Password">
        <Field
          style={form.field}
          value={password}
          onChangeText={(text) => { setPassword(text); setError(null); }}
          secureTextEntry
          autoComplete="current-password"
          editable={!busy}
          onSubmitEditing={submit}
          accessibilityLabel="Password"
        />
      </LabelledField>

      {error ? <Text style={form.formError} accessibilityRole="alert" testID="sign-in-error">{error}</Text> : null}
      {error && hint ? <Text style={form.formHint} testID="sign-in-lockout-hint">{LOCKOUT_HINT}</Text> : null}

      <Button label="Sign In" onPress={submit} busy={busy} disabled={coolingDown} style={form.button} testID="sign-in-submit" />

      <ForgottenPassword onUseCode={() => onForgotPassword(loginName)} />

      {limits.signUp && (
        <View style={form.linkRow}>
          <Text style={form.linkLead}>New here? </Text>
          <TouchableOpacity onPress={onSignUp} accessibilityRole="button" accessibilityLabel="Create an account">
            <Text style={form.link}>Create an account</Text>
          </TouchableOpacity>
        </View>
      )}
    </LocalAuthShell>
  );
};

/**
 * What to do about a forgotten password. A built-in account has no email to
 * send a link to: the sysop issues a one-time reset code from the console,
 * and the player types it on the next screen (LocalResetPasswordScreen).
 */
const ForgottenPassword: React.FC<{ onUseCode: () => void }> = ({ onUseCode }) => (
  <View style={form.linkRow}>
    <Text style={form.linkLead}>Forgot your password? Ask the sysop of this BBS for a reset code. </Text>
    <TouchableOpacity onPress={onUseCode} accessibilityRole="button" accessibilityLabel="Use a reset code" testID="forgot-password">
      <Text style={form.link}>Use a reset code</Text>
    </TouchableOpacity>
  </View>
);
