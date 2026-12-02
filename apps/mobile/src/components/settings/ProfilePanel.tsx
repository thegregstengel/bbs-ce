import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { authFacade } from '../../../services/auth';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
// Account-level surfaces cross the seam in actions.ts (build-level gate):
// legacy builds keep the v1 callables, per-env builds ride tRPC.
import { playerUpdateProfile, playerRenameStatus } from '../../../services/actions';
import { COLORS, RADIUS, SPACING, TEXT, withAlpha } from '../../theme';
import { Panel, Row } from '../ui';
import { SettingInput } from './SettingInput';
// Built-in accounts (a self-hosted BBS, web only): the login name and the
// change-password form. On native this resolves to a placeholder that renders
// nothing, and it is only ever rendered when `authFacade.mode === 'local'`.
import { LocalAccountSection } from './LocalAccountSection';

/**
 * ProfilePanel (3.0 E5, registry key `settings.profile`) — the captain's
 * account identity: the visible handle (rename w/ server cooldown, gap #35),
 * the email + password reset for email accounts, the Google badge. Lifted
 * out of SettingsScreenV2 verbatim; `displayName` is published up so the
 * Feedback panel can sign its submissions the way it always did.
 */
export const ProfilePanel: React.FC<{ onDisplayNameChange?: (name: string) => void }> = ({ onDisplayNameChange }) => {
  const { user } = useAuth();
  const { toast } = useToast();
  const { refreshProfile } = usePlayerProfile();
  const [editingProfile, setEditingProfile] = useState(false);
  const [settings, setSettings] = useState({
    displayName: user?.displayName || 'Captain',
    email: user?.email || '',
  });

  useEffect(() => {
    onDisplayNameChange?.(settings.displayName);
  }, [settings.displayName, onDisplayNameChange]);

  /**
   * Rename status (gap #35). `user.displayName` here is the FIREBASE account
   * label; the name the galaxy sees is the season handle, and the two can
   * differ for anyone who joined under a different name. The server also owns
   * the cooldown clock, so the control renders off this rather than a mirror
   * of `meta_social.rename.cooldownHours`.
   */
  const [renameState, setRenameState] = useState<{ handle: string | null; availableAt: string | null }>({
    handle: null,
    availableAt: null,
  });
  const renameLockedFor = (() => {
    if (!renameState.availableAt) return 0;
    const ms = new Date(renameState.availableAt).getTime() - Date.now();
    return ms > 0 ? Math.ceil(ms / 3_600_000) : 0;
  })();

  const loadRenameStatus = useCallback(async () => {
    const res = await playerRenameStatus();
    if (!res.ok) return;
    setRenameState({ handle: res.data.handle ?? null, availableAt: res.data.renameAvailableAt ?? null });
    // Seed the editor with the VISIBLE name when there is one.
    if (res.data.handle) setSettings((prev) => ({ ...prev, displayName: res.data.handle }));
  }, []);

  useEffect(() => {
    void loadRenameStatus();
  }, [loadRenameStatus]);

  const isGoogleUser = user?.providerIds.includes('google.com');
  const isEmailUser = user?.providerIds.includes('password');

  const sendReset = async () => {
    const email = user?.email;
    if (!email) {
      toast.error('Change Password', 'No email is associated with this account.');
      return;
    }
    try {
      await authFacade.sendPasswordResetEmail(email);
      toast.success('Change Password', `Password reset email sent to ${email}`);
    } catch (error: any) {
      toast.error('Change Password', error?.message || 'Failed to send reset email. Try again.');
    }
  };

  const save = async () => {
    try {
      // Gap #35: compare against the VISIBLE name when we have
      // it — comparing against the Firebase label made a real
      // handle change look like a no-op and skip the call.
      const current = renameState.handle ?? user?.displayName;
      if (settings.displayName !== current) {
        const result = await playerUpdateProfile({ displayName: settings.displayName });
        if (!result.ok) {
          toast.error('Error', result.message || 'Failed to update profile');
          return;
        }
        await authFacade.updateDisplayName(settings.displayName);
        await loadRenameStatus();
        // The header/profile reads players.handle — pull it fresh.
        refreshProfile?.();
      }
      toast.success('Success', 'Profile updated!');
      setEditingProfile(false);
    } catch (error) {
      toast.error('Error', 'Failed to update profile');
    }
  };

  const cancel = () => {
    setEditingProfile(false);
    setSettings(prev => ({
      ...prev,
      displayName: user?.displayName || 'Captain',
      email: user?.email || '',
    }));
  };

  return (
    <Panel title="Profile" emoji="👤" accent="info" value={editingProfile ? 'editing' : undefined} panelKey="settings.profile">
      {editingProfile ? (
        <>
          <SettingInput
            title="Captain Name"
            subtitle={
              renameLockedFor > 0
                ? `Locked — you can change your name again in ${renameLockedFor}h`
                : 'This is the name the galaxy sees. Changing it posts a public notice.'
            }
            value={settings.displayName}
            editable={renameLockedFor === 0}
            onChangeText={(text) => setSettings(prev => ({ ...prev, displayName: text }))}
            placeholder="Enter captain name"
            accessibilityLabel="Captain name"
          />

          {isEmailUser && (
            <>
              <SettingInput
                title="Email"
                subtitle="Contact support to change your account email"
                value={settings.email}
                editable={false}
                accessibilityLabel="Email"
              />
              <Row
                title="Change Password"
                detail="Sends a password-reset link to your email"
                action={{ label: 'Update', onPress: () => void sendReset(), tone: 'ghost' }}
              />
            </>
          )}

          <Row title="Save Changes" action={{ label: 'Save', onPress: () => void save() }} />
          <Row title="Cancel" action={{ label: 'Cancel', onPress: cancel, tone: 'ghost' }} />
        </>
      ) : (
        <>
          <View style={styles.profileInfo}>
            <Text style={styles.profileName}>{settings.displayName}</Text>
            <Text style={styles.profileEmail}>{user?.email}</Text>
            {isGoogleUser && (
              <View style={styles.providerBadge}>
                <Text style={styles.providerText}>Google Account</Text>
              </View>
            )}
          </View>
          <Row title="Edit Profile" detail="Captain name, email, password" action={{ label: 'Edit', onPress: () => setEditingProfile(true), tone: 'ghost' }} />
          {authFacade.mode === 'local' ? <LocalAccountSection /> : null}
        </>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  profileInfo: { marginBottom: SPACING.SM },
  profileName: { ...TEXT.PAGE_TITLE, fontSize: 20 },
  profileEmail: { ...TEXT.ROW_DETAIL, fontSize: 14, marginTop: 4 },
  providerBadge: {
    backgroundColor: withAlpha(COLORS.BLUE, 0.2),
    paddingHorizontal: SPACING.SM,
    paddingVertical: 4,
    borderRadius: RADIUS.SM,
    marginTop: SPACING.SM,
    alignSelf: 'flex-start',
  },
  providerText: { ...TEXT.DIM, color: COLORS.BLUE, fontSize: 12 },
});
