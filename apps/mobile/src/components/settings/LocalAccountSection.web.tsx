import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { authFacade } from '../../../services/auth';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { changePasswordError, changePasswordProblem, cooldownAfter, type ChangePasswordField } from '../../screens/local/formErrors';
import { PlainHttpWarning } from '../../screens/local/LocalAuthShell';
import { useAccountLimits } from '../../screens/local/useAccountLimits';
import { useCooldown } from '../../screens/local/useCooldown';
import { checkNewPassword } from '../../screens/local/validation';
import { COLORS, SPACING, TEXT } from '../../theme';
import { Button, Row } from '../ui';
import { SettingInput } from './SettingInput';

/**
 * The built-in-account rows of the Profile panel — WEB, and only on a
 * self-hosted BBS (`authFacade.mode === 'local'`; ProfilePanel checks). A
 * Firebase account never sees this: its password row is the reset email, in
 * ProfilePanel, untouched.
 *
 * Two things a built-in account has that a Firebase one does not:
 *   - a LOGIN NAME, fixed for life and not the captain name — shown, never
 *     editable;
 *   - a password the game server keeps, changed here with the current one
 *     (`auth.changePassword`). The server then ends every OTHER session of the
 *     account; this page carries on with the new one it is handed
 *     (services/auth/localAuth.ts).
 *
 * The form does not hammer: one request per press, the current-password box
 * is emptied after a wrong one (which the server counts toward the account's
 * lockout), and a "slow down" answer keeps the button off for a while.
 */
export const LocalAccountSection: React.FC = () => {
  const { user } = useAuth();
  const { toast } = useToast();
  const limits = useAccountLimits();
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: ChangePasswordField | 'confirmation'; message: string } | null>(null);
  const { coolingDown, start: startCooldown } = useCooldown();

  const close = () => {
    setOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmation('');
    setError(null);
  };

  const submit = async () => {
    if (busy || coolingDown) return;
    const pass = checkNewPassword(newPassword, confirmation, limits);
    const problem =
      changePasswordProblem(currentPassword, newPassword) ??
      (pass.ok ? null : { field: pass.message.includes('do not match') ? ('confirmation' as const) : ('newPassword' as const), message: pass.message });
    if (problem || !pass.ok) {
      setError(problem);
      return;
    }
    if (!authFacade.changePassword) {
      setError({ field: null, message: 'This account cannot change its password here.' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await authFacade.changePassword({ currentPassword, newPassword: pass.value });
      close();
      toast.success('Password changed', 'You are still signed in here. Every other browser and device has been signed out.');
    } catch (err) {
      setError(changePasswordError(err));
      // Make the next try a deliberate one.
      setCurrentPassword('');
      startCooldown(cooldownAfter(err));
    }
    setBusy(false);
  };

  return (
    <View testID="local-account-section">
      <Row
        title="Login name"
        detail="What you sign in with. It is permanent and is not your captain name."
        value={user?.loginName ?? ''}
      />
      {open ? (
        <View style={styles.form}>
          <PlainHttpWarning style={styles.warning} />
          <SettingInput
            title="Current password"
            value={currentPassword}
            onChangeText={(text) => { setCurrentPassword(text); setError(null); }}
            secureTextEntry
            autoComplete="current-password"
            editable={!busy}
            accessibilityLabel="Current password"
          />
          <SettingInput
            title="New password"
            subtitle={`At least ${limits.password.minLength} characters.`}
            value={newPassword}
            onChangeText={(text) => { setNewPassword(text); setError(null); }}
            secureTextEntry
            autoComplete="new-password"
            editable={!busy}
            accessibilityLabel="New password"
          />
          <SettingInput
            title="New password again"
            value={confirmation}
            onChangeText={(text) => { setConfirmation(text); setError(null); }}
            secureTextEntry
            autoComplete="new-password"
            editable={!busy}
            onSubmitEditing={() => void submit()}
            accessibilityLabel="New password again"
          />
          {error ? (
            <Text style={styles.error} accessibilityRole="alert" testID="change-password-error">{error.message}</Text>
          ) : (
            <Text style={styles.note}>Changing it signs out every other browser and device. You stay signed in here.</Text>
          )}
          <Button label="Save New Password" onPress={() => void submit()} busy={busy} disabled={coolingDown} testID="change-password-submit" />
          <Button label="Cancel" tone="ghost" onPress={close} disabled={busy} />
        </View>
      ) : (
        <Row
          title="Change Password"
          detail="Needs your current password. Forgotten it? The sysop can issue a reset code."
          action={{ label: 'Change', onPress: () => setOpen(true), tone: 'ghost' }}
          testID="change-password-row"
        />
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  form: { paddingTop: SPACING.SM, gap: SPACING.XS },
  warning: { marginBottom: SPACING.SM },
  error: { ...TEXT.ROW_DETAIL, color: COLORS.DANGER, marginVertical: SPACING.SM },
  note: { ...TEXT.ROW_DETAIL, marginVertical: SPACING.SM },
});
