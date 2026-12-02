import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { authFacade } from '../../services/auth';
import { useAuth } from '../contexts/AuthContext';

interface GamerNameSetupScreenProps {
  onComplete: () => void;
}

export const GamerNameSetupScreen: React.FC<GamerNameSetupScreenProps> = ({ onComplete }) => {
  const { user, completeOnboarding } = useAuth();
  const [gamerName, setGamerName] = useState(user?.displayName || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const validateGamerName = (name: string) => {
    const nameRegex = /^[a-zA-Z0-9\s\-_.]+$/;
    return nameRegex.test(name) && name.length >= 2 && name.length <= 20;
  };

  const handleSaveGamerName = async () => {
    if (!gamerName.trim()) {
      setError('Gamer name is required');
      return;
    }
    
    if (!validateGamerName(gamerName.trim())) {
      setError('Name must be 2-20 characters (letters, numbers, spaces, -, _, .)');
      return;
    }

    if (!user) {
      setError('No user found');
      return;
    }

    setLoading(true);
    setError('');
    
    try {
      await authFacade.updateDisplayName(gamerName.trim());
      
      await completeOnboarding();
      onComplete();
    } catch (error: any) {
      console.error('Error updating profile:', error);
      setError('Failed to save gamer name. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleSkip = async () => {
    try {
      await completeOnboarding();
      onComplete();
    } catch (error) {
      console.error('Error completing onboarding:', error);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
    <KeyboardAvoidingView 
      style={styles.container} 
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={styles.content}>
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.title}>Choose Your Call Sign</Text>
          <Text style={styles.subtitle}>
            How should other captains identify you in the galaxy?
          </Text>
        </View>

        {/* Form */}
        <View style={styles.formContainer}>
          <View style={styles.inputGroup}>
            <Text style={styles.label}>Gamer Name</Text>
            <TextInput
              style={[styles.input, error && styles.inputError]}
              placeholder="Captain Stardust"
              placeholderTextColor="#6a6a7e"
              value={gamerName}
              onChangeText={(text) => {
                setGamerName(text);
                setError('');
              }}
              autoCapitalize="words"
              maxLength={20}
              accessibilityLabel="Gamer name"
            />
            {error && <Text style={styles.errorText}>{error}</Text>}
            <Text style={styles.helperText}>
              This will be your display name in leaderboards and social features
            </Text>
          </View>

          <TouchableOpacity
            style={[styles.saveButton, loading && styles.disabledButton]}
            onPress={handleSaveGamerName}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel="Save gamer name"
          >
            <Text style={[styles.saveButtonText, loading && styles.disabledButtonText]}>
              {loading ? 'Saving...' : 'Set Call Sign'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.skipButton}
            onPress={handleSkip}
            accessibilityRole="button"
            accessibilityLabel="Skip for now"
          >
            <Text style={styles.skipButtonText}>Skip for now</Text>
          </TouchableOpacity>
        </View>
      </View>
    </KeyboardAvoidingView>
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
    paddingTop: 60,
    paddingBottom: 40,
    justifyContent: 'center',
  },
  header: {
    marginBottom: 40,
    alignItems: 'center',
  },
  title: {
    color: '#ccd6f6',
    fontSize: 28,
    fontWeight: '700',
    marginBottom: 8,
    textAlign: 'center',
  },
  subtitle: {
    color: '#8892b0',
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
  },
  formContainer: {
    alignItems: 'center',
  },
  inputGroup: {
    width: '100%',
    marginBottom: 32,
  },
  label: {
    color: '#ccd6f6',
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 8,
    textAlign: 'center',
  },
  input: {
    backgroundColor: '#16213e',
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 16,
    color: '#ccd6f6',
    fontSize: 18,
    borderWidth: 2,
    borderColor: '#1e2a4a',
    textAlign: 'center',
    fontWeight: '600',
  },
  inputError: {
    borderColor: '#ff6b6b',
  },
  errorText: {
    color: '#ff6b6b',
    fontSize: 14,
    marginTop: 8,
    textAlign: 'center',
  },
  helperText: {
    color: '#8892b0',
    fontSize: 13,
    marginTop: 8,
    textAlign: 'center',
    lineHeight: 18,
  },
  saveButton: {
    backgroundColor: '#64ffda',
    paddingVertical: 16,
    paddingHorizontal: 32,
    borderRadius: 12,
    alignItems: 'center',
    marginBottom: 16,
    shadowColor: '#64ffda',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 8,
    minWidth: 200,
  },
  saveButtonText: {
    color: '#0a192f',
    fontSize: 18,
    fontWeight: '700',
  },
  disabledButton: {
    backgroundColor: '#2a2a3e',
    shadowOpacity: 0,
    elevation: 0,
  },
  disabledButtonText: {
    color: '#6a6a7e',
  },
  skipButton: {
    paddingVertical: 12,
    paddingHorizontal: 24,
  },
  skipButtonText: {
    color: '#8892b0',
    fontSize: 16,
    fontWeight: '500',
  },
});