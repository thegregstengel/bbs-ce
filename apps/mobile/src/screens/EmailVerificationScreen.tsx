import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { authFacade } from '../../services/auth';
import { useToast } from '../contexts/ToastContext';

interface EmailVerificationScreenProps {
  onVerified: () => void;
}

export const EmailVerificationScreen: React.FC<EmailVerificationScreenProps> = ({ onVerified }) => {
  const { toast } = useToast();
  const [checking, setChecking] = useState(false);
  const [resending, setResending] = useState(false);

  const handleCheckVerification = async () => {
    if (!authFacade.currentUser) return;

    setChecking(true);
    try {
      const user = await authFacade.reloadUser();
      if (user?.emailVerified) {
        onVerified();
      } else {
        toast.error('Not Yet Verified', 'Please click the link in your email first.');
      }
    } catch (error) {
      console.error('Error checking verification:', error);
      toast.error('Error', 'Could not check verification status. Try again.');
    } finally {
      setChecking(false);
    }
  };

  const handleResendEmail = async () => {
    if (!authFacade.currentUser) return;

    setResending(true);
    try {
      await authFacade.sendEmailVerification();
      toast.success('Email Sent', 'A new verification email has been sent.');
    } catch (error: any) {
      if (error.code === 'auth/too-many-requests') {
        toast.error('Slow Down', 'Too many requests. Please wait before trying again.');
      } else {
        toast.error('Error', 'Could not send verification email. Try again later.');
      }
    } finally {
      setResending(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await authFacade.signOut();
    } catch (error) {
      console.error('Sign out error:', error);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <Text style={styles.icon}>✉️</Text>
        <Text style={styles.title}>Verify Your Email</Text>
        <Text style={styles.subtitle}>
          We sent a verification link to your email address. Click the link to activate your account.
        </Text>

        <TouchableOpacity
          style={[styles.primaryButton, checking && styles.disabledButton]}
          onPress={handleCheckVerification}
          disabled={checking}
          accessibilityRole="button"
          accessibilityLabel="I've verified my email"
        >
          <Text style={[styles.primaryButtonText, checking && styles.disabledButtonText]}>
            {checking ? 'Checking...' : "I've Verified My Email"}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.secondaryButton, resending && styles.disabledButton]}
          onPress={handleResendEmail}
          disabled={resending}
          accessibilityRole="button"
          accessibilityLabel="Resend verification email"
        >
          <Text style={[styles.secondaryButtonText, resending && styles.disabledButtonText]}>
            {resending ? 'Sending...' : 'Resend Verification Email'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.linkButton}
          onPress={handleSignOut}
          accessibilityRole="button"
          accessibilityLabel="Sign out and go back"
        >
          <Text style={styles.linkText}>← Sign out</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0a192f',
  },
  content: {
    flex: 1,
    paddingHorizontal: 24,
    justifyContent: 'center',
    alignItems: 'center',
  },
  icon: {
    fontSize: 48,
    marginBottom: 24,
  },
  title: {
    color: '#ccd6f6',
    fontSize: 28,
    fontWeight: '700',
    marginBottom: 12,
    textAlign: 'center',
  },
  subtitle: {
    color: '#8892b0',
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
    marginBottom: 40,
    maxWidth: 320,
  },
  primaryButton: {
    backgroundColor: '#64ffda',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    alignItems: 'center',
    width: '100%',
    maxWidth: 320,
    marginBottom: 16,
    shadowColor: '#64ffda',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 8,
  },
  primaryButtonText: {
    color: '#0a192f',
    fontSize: 18,
    fontWeight: '700',
  },
  secondaryButton: {
    backgroundColor: '#16213e',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    alignItems: 'center',
    width: '100%',
    maxWidth: 320,
    marginBottom: 24,
    borderWidth: 2,
    borderColor: '#1e2a4a',
  },
  secondaryButtonText: {
    color: '#ccd6f6',
    fontSize: 16,
    fontWeight: '600',
  },
  disabledButton: {
    backgroundColor: '#2a2a3e',
    shadowOpacity: 0,
    elevation: 0,
    borderColor: '#2a2a3e',
  },
  disabledButtonText: {
    color: '#6a6a7e',
  },
  linkButton: {
    paddingVertical: 8,
  },
  linkText: {
    color: '#64ffda',
    fontSize: 16,
    fontWeight: '500',
  },
});
