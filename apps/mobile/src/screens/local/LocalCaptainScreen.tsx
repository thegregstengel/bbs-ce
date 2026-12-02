import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text } from 'react-native';
import { authFacade } from '../../../services/auth';
import { readableMessage } from '../../../services/auth/localAuthApi';
import { Button, Field, LoadingState } from '../../components/ui';
import { useAuth } from '../../contexts/AuthContext';
import { LabelledField, LocalAuthShell, localFormStyles as form } from './LocalAuthShell';
import { takePendingCaptainName } from './pendingCaptain';
import { checkCaptainName } from './validation';

/**
 * Create the captain for a signed-in built-in account that has none.
 *
 * Reached two ways:
 *   - straight from sign-up, carrying the name typed there. It is used at
 *     once, and if the server takes it the player never sees this form;
 *   - by an account whose captain was never created — the name was refused,
 *     or the page was closed between the two calls, on this visit or an
 *     earlier one. The form asks.
 *
 * Either way the player is already signed in, so a refused name (screening,
 * characters, length) is fixed here by choosing another; the account is
 * never left without a way to get a captain. `completeOnboarding` is the
 * same `player.bootstrap` path every other account uses.
 */
export const LocalCaptainScreen: React.FC = () => {
  const { user, completeOnboarding, signOut } = useAuth();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The name carried over from sign-up, tried once on arrival.
  const [arriving, setArriving] = useState(true);
  const started = useRef(false);

  const create = useCallback(async (raw: string) => {
    const checked = checkCaptainName(raw);
    if (!checked.ok) {
      setError(checked.message);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Local mode: this only tells the facade the name (no server call);
      // completeOnboarding then creates the captain under it.
      await authFacade.updateDisplayName(checked.value);
      await completeOnboarding();
      // Success: the app swaps this screen out.
    } catch (err) {
      const message = err instanceof Error && err.message ? readableMessage(err.message) : '';
      setError(message || 'Could not create your captain. Please try again.');
      setBusy(false);
    }
  }, [completeOnboarding]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const carried = takePendingCaptainName();
    if (carried) {
      setName(carried);
      void create(carried).finally(() => setArriving(false));
    } else {
      setArriving(false);
    }
  }, [create]);

  if (arriving) {
    return (
      <LocalAuthShell title="Creating your captain">
        <LoadingState panels={1} />
      </LocalAuthShell>
    );
  }

  return (
    <LocalAuthShell
      title="Name your captain"
      subtitle={`You are signed in${user?.loginName ? ` as ${user.loginName}` : ''}. Choose the name other captains will see.`}
    >
      <LabelledField
        label="Captain name"
        hint="Letters, numbers and spaces. You can change it later."
        error={error}
      >
        <Field
          style={[form.field, error ? form.fieldError : null]}
          value={name}
          onChangeText={(text) => { setName(text); setError(null); }}
          autoCapitalize="words"
          autoCorrect={false}
          maxLength={20}
          editable={!busy}
          onSubmitEditing={() => void create(name)}
          accessibilityLabel="Captain name"
        />
      </LabelledField>

      <Button label="Create Captain" onPress={() => void create(name)} busy={busy} style={form.button} testID="captain-submit" />
      <Button label="Sign Out" tone="ghost" onPress={() => { signOut().catch(() => {}); }} disabled={busy} />
      <Text style={form.note}>Your login name does not change; only this name is shown in the game.</Text>
    </LocalAuthShell>
  );
};
