import React from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { Panel, Row } from '../ui';

/**
 * AccountPanel (3.0 E5, registry key `settings.account`) — sign out (confirm)
 * and the danger row that opens the typed-confirm DeleteAccountModal (Play
 * Store compliance).
 */
export const AccountPanel: React.FC<{ onDeleteAccount: () => void }> = ({ onDeleteAccount }) => {
  const { signOut } = useAuth();
  const { toast, confirm } = useToast();

  const handleSignOut = () => {
    confirm({
      title: 'Sign Out',
      message: 'Are you sure you want to sign out?',
      confirmText: 'Sign Out',
      destructive: true,
      onConfirm: async () => {
        try {
          await signOut();
        } catch (error) {
          toast.error('Error', 'Failed to sign out');
        }
      },
    });
  };

  return (
    <Panel title="Account" emoji="🔐" accent="danger" panelKey="settings.account">
      <Row title="Sign Out" detail="Sign out of your account" action={{ label: 'Sign Out', onPress: handleSignOut, tone: 'ghost' }} />
      <Row title="Delete Account" detail="Permanently delete your login and personal data" action={{ label: 'Delete', onPress: onDeleteAccount, tone: 'danger' }} />
    </Panel>
  );
};
