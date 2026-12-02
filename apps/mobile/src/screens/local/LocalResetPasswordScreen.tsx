import React, { useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { authFacade } from '../../../services/auth';
import { Button, Field } from '../../components/ui';
import { cooldownAfter, resetCodeError } from './formErrors';
import { LabelledField, LocalAuthShell, localFormStyles as form } from './LocalAuthShell';
import { useAccountLimits } from './useAccountLimits';
import { useCooldown } from './useCooldown';
import { checkNewPassword, checkResetCode } from './validation';

type FieldErrors = { loginName?: string; code?: string; newPassword?: string; confirmation?: string };

/**
 * "Forgot your password?" on a self-hosted BBS.
 *
 * There is ONE way back in today: a one-time reset code. The sysop issues it
 * from the console's Accounts desk and gives it to the player, who types it
 * here with their login name and a new password (`auth.redeemResetCode`).
 *
 * This component is the frame; `ResetWithCode` is that one way. When a BBS
 * has email (plan §4.4, not built) a second way — "email me a link" — is a
 * second component beside it and a choice between the two here. Nothing for
 * it exists yet, on purpose.
 *
 * Redeeming a code does NOT sign the player in: the server sets the password
 * and ends every session. `onDone` goes back to the sign-in screen, which
 * says so and has the login name filled in.
 */
export const LocalResetPasswordScreen: React.FC<{
  initialLoginName?: string;
  onDone: (loginName: string) => void;
  onCancel: () => void;
}> = ({ initialLoginName, onDone, onCancel }) => (
  <LocalAuthShell
    title="Reset your password"
    subtitle="Ask the sysop of this BBS for a one-time reset code, then choose a new password here."
  >
    <ResetWithCode initialLoginName={initialLoginName} onDone={onDone} />
    <View style={form.linkRow}>
      <Text style={form.linkLead}>Remembered it? </Text>
      <TouchableOpacity onPress={onCancel} accessibilityRole="button" accessibilityLabel="Back to sign in">
        <Text style={form.link}>Back to sign in</Text>
      </TouchableOpacity>
    </View>
  </LocalAuthShell>
);

const ResetWithCode: React.FC<{ initialLoginName?: string; onDone: (loginName: string) => void }> = ({ initialLoginName, onDone }) => {
  const limits = useAccountLimits();
  const [loginName, setLoginName] = useState(initialLoginName ?? '');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const { coolingDown, start: startCooldown } = useCooldown();

  const clear = (field: keyof FieldErrors) => {
    setErrors((prev) => ({ ...prev, [field]: undefined }));
    setFormError(null);
  };

  const submit = async () => {
    if (busy || coolingDown) return;
    // Only "is there something to send": the login name's rules and the
    // code's shape are the server's to judge — it gives one answer for every
    // login name and code that do not work, and so must this form.
    const login = loginName.trim();
    const typedCode = checkResetCode(code);
    const pass = checkNewPassword(newPassword, confirmation, limits);
    const next: FieldErrors = {};
    if (login.length === 0) next.loginName = 'Enter your login name.';
    if (!typedCode.ok) next.code = typedCode.message;
    if (!pass.ok) {
      if (pass.message.includes('do not match')) next.confirmation = pass.message;
      else next.newPassword = pass.message;
    }
    setErrors(next);
    setFormError(null);
    if (login.length === 0 || !typedCode.ok || !pass.ok) return;

    if (!authFacade.redeemResetCode) {
      setFormError('This BBS does not use reset codes.');
      return;
    }
    setBusy(true);
    try {
      await authFacade.redeemResetCode({ identifier: login, code: typedCode.value, newPassword: pass.value });
      onDone(login);
    } catch (err) {
      const { field, message } = resetCodeError(err);
      if (field) setErrors({ [field]: message });
      else setFormError(message);
      startCooldown(cooldownAfter(err));
      setBusy(false);
    }
  };

  return (
    <>
      <LabelledField label="Login name" hint="The name you sign in with — not your captain name." error={errors.loginName}>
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
        label="Reset code"
        hint="Sixteen letters and digits from the sysop. Capitals, spaces and dashes do not matter. It works once."
        error={errors.code}
      >
        <Field
          style={[form.field, errors.code ? form.fieldError : null]}
          value={code}
          onChangeText={(text) => { setCode(text); clear('code'); }}
          autoCapitalize="characters"
          autoCorrect={false}
          autoComplete="off"
          maxLength={64}
          editable={!busy}
          accessibilityLabel="Reset code"
          testID="reset-code"
        />
      </LabelledField>

      <LabelledField label="New password" hint={`At least ${limits.password.minLength} characters.`} error={errors.newPassword}>
        <Field
          style={[form.field, errors.newPassword ? form.fieldError : null]}
          value={newPassword}
          onChangeText={(text) => { setNewPassword(text); clear('newPassword'); }}
          secureTextEntry
          autoComplete="new-password"
          editable={!busy}
          accessibilityLabel="New password"
        />
      </LabelledField>

      <LabelledField label="New password again" error={errors.confirmation}>
        <Field
          style={[form.field, errors.confirmation ? form.fieldError : null]}
          value={confirmation}
          onChangeText={(text) => { setConfirmation(text); clear('confirmation'); }}
          secureTextEntry
          autoComplete="new-password"
          editable={!busy}
          onSubmitEditing={submit}
          accessibilityLabel="New password again"
        />
      </LabelledField>

      {formError ? <Text style={form.formError} accessibilityRole="alert" testID="reset-error">{formError}</Text> : null}

      <Button label="Change Password" onPress={submit} busy={busy} disabled={coolingDown} style={form.button} testID="reset-submit" />
    </>
  );
};
