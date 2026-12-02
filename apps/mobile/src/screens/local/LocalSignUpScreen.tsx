import React, { useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { authFacade } from '../../../services/auth';
import { LocalAuthError } from '../../../services/auth/localAuthApi';
import { Button, Field } from '../../components/ui';
import { LabelledField, LocalAuthShell, localFormStyles as form } from './LocalAuthShell';
import { setPendingCaptainName } from './pendingCaptain';
import { useAccountLimits } from './useAccountLimits';
import { checkCaptainName, checkInviteCode, checkLoginName, checkNewPassword } from './validation';

type FieldErrors = { loginName?: string; password?: string; confirmation?: string; captainName?: string; inviteCode?: string };

/**
 * Create a built-in account on a self-hosted BBS: login name, password
 * (twice) and the captain's name. No email, no verification step.
 *
 * Two things are made, by two calls: the ACCOUNT here (`auth.signUp`), and
 * the CAPTAIN right after it (`player.bootstrap`, which needs the new
 * account's token). The captain name is handed to the captain-setup step
 * (pendingCaptain.ts), which uses it at once; the player only meets that
 * step if the name is refused — taken words, screening — and can then pick
 * another while already signed in.
 */
export const LocalSignUpScreen: React.FC<{ onSignIn: () => void }> = ({ onSignIn }) => {
  const limits = useAccountLimits();
  const [loginName, setLoginName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [captainName, setCaptainName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const clear = (field: keyof FieldErrors) => {
    setErrors((prev) => ({ ...prev, [field]: undefined }));
    setFormError(null);
  };

  const submit = async () => {
    if (busy) return;
    const login = checkLoginName(loginName, limits);
    const pass = checkNewPassword(password, confirmation, limits);
    const captain = checkCaptainName(captainName);
    // Asked for only when this BBS's sign-up needs it (`auth.methods`).
    const invite = limits.inviteCodeRequired ? checkInviteCode(inviteCode) : null;
    const next: FieldErrors = {};
    if (!login.ok) next.loginName = login.message;
    if (!pass.ok) {
      if (pass.message.includes('do not match')) next.confirmation = pass.message;
      else next.password = pass.message;
    }
    if (!captain.ok) next.captainName = captain.message;
    if (invite && !invite.ok) next.inviteCode = invite.message;
    setErrors(next);
    setFormError(null);
    if (!login.ok || !pass.ok || !captain.ok || (invite && !invite.ok)) return;

    setBusy(true);
    setPendingCaptainName(captain.value);
    try {
      await authFacade.signUpWithPassword({
        identifier: login.value,
        password: pass.value,
        displayName: captain.value,
        // Sent only when this BBS asks for one.
        ...(invite ? { inviteCode: invite.value } : {}),
      });
      // The auth state change swaps this screen out.
    } catch (err) {
      setPendingCaptainName(null);
      setBusy(false);
      if (err instanceof LocalAuthError && err.kind === 'forbidden' && limits.inviteCodeRequired) {
        // The server's own sentence ("That invite code is not right…"), under its field.
        setErrors({ inviteCode: err.message });
      } else if (err instanceof LocalAuthError && (err.kind === 'conflict' || err.kind === 'invalid')) {
        // The server's own sentence, under the field it is about.
        if (/password/i.test(err.message)) setErrors({ password: err.message });
        else setErrors({ loginName: err.message });
      } else {
        setFormError(err instanceof LocalAuthError ? err.message : 'Could not create the account. Please try again.');
      }
    }
  };

  if (!limits.signUp) {
    return (
      <LocalAuthShell title="Sign-up is closed" subtitle="This BBS is not taking new accounts right now. Ask the sysop for one.">
        <Button label="Back to sign in" tone="ghost" onPress={onSignIn} style={form.button} />
      </LocalAuthShell>
    );
  }

  return (
    <LocalAuthShell title="Join the galaxy" subtitle="Create your account and name your captain.">
      <LabelledField
        label="Login name"
        hint={`What you type to sign in — not your captain name, and other players never see it. ${limits.loginName.minLength}-${limits.loginName.maxLength} characters: letters, digits, "_" or "-". It is permanent: it cannot be changed later.`}
        error={errors.loginName}
      >
        <Field
          style={[form.field, errors.loginName ? form.fieldError : null]}
          value={loginName}
          onChangeText={(text) => { setLoginName(text); clear('loginName'); }}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="username"
          maxLength={64}
          editable={!busy}
          accessibilityLabel="Login name"
        />
      </LabelledField>

      <LabelledField
        label="Password"
        hint={`At least ${limits.password.minLength} characters. There is no email reset: if you forget it, the sysop gives you a one-time reset code.`}
        error={errors.password}
      >
        <Field
          style={[form.field, errors.password ? form.fieldError : null]}
          value={password}
          onChangeText={(text) => { setPassword(text); clear('password'); }}
          secureTextEntry
          autoComplete="new-password"
          editable={!busy}
          accessibilityLabel="Password"
        />
      </LabelledField>

      <LabelledField label="Password again" error={errors.confirmation}>
        <Field
          style={[form.field, errors.confirmation ? form.fieldError : null]}
          value={confirmation}
          onChangeText={(text) => { setConfirmation(text); clear('confirmation'); }}
          secureTextEntry
          autoComplete="new-password"
          editable={!busy}
          accessibilityLabel="Password again"
        />
      </LabelledField>

      <LabelledField
        label="Captain name"
        hint="The name other captains see. Letters, numbers and spaces. You can change it later."
        error={errors.captainName}
      >
        <Field
          style={[form.field, errors.captainName ? form.fieldError : null]}
          value={captainName}
          onChangeText={(text) => { setCaptainName(text); clear('captainName'); }}
          autoCapitalize="words"
          autoCorrect={false}
          maxLength={20}
          editable={!busy}
          onSubmitEditing={submit}
          accessibilityLabel="Captain name"
        />
      </LabelledField>

      {limits.inviteCodeRequired ? (
        <LabelledField label="Invite code" hint="This BBS is invitation-only. The sysop gives the code out." error={errors.inviteCode}>
          <Field
            style={[form.field, errors.inviteCode ? form.fieldError : null]}
            value={inviteCode}
            onChangeText={(text) => { setInviteCode(text); clear('inviteCode'); }}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={200}
            editable={!busy}
            onSubmitEditing={submit}
            accessibilityLabel="Invite code"
            testID="sign-up-invite-code"
          />
        </LabelledField>
      ) : null}

      {formError ? <Text style={form.formError} accessibilityRole="alert" testID="sign-up-error">{formError}</Text> : null}

      <Button label="Create Account" onPress={submit} busy={busy} style={form.button} testID="sign-up-submit" />

      <View style={form.linkRow}>
        <Text style={form.linkLead}>Already have an account? </Text>
        <TouchableOpacity onPress={onSignIn} accessibilityRole="button" accessibilityLabel="Sign in instead">
          <Text style={form.link}>Sign in</Text>
        </TouchableOpacity>
      </View>
    </LocalAuthShell>
  );
};
