import React from 'react';
import { Text } from 'react-native';
import { Button, StatusBanner } from '../../components/ui';
import type { SetupPhase } from '../../../services/setupStatus';
import { LocalAuthShell, localFormStyles as form } from './LocalAuthShell';

const COPY: Record<Exclude<SetupPhase, 'ready'>, { title: string; subtitle: string }> = {
  unclaimed: {
    title: 'This BBS is being set up',
    subtitle: 'Its sysop has not finished setting it up yet. Check back soon.',
  },
  noSeason: {
    title: 'This BBS is being set up',
    subtitle: 'There is no galaxy to play in yet — the sysop is still setting things up. Check back soon.',
  },
  building: {
    title: 'The galaxy is being built',
    subtitle: 'A large galaxy takes a few minutes to generate. This page carries on by itself when it is ready.',
  },
};

/**
 * What a self-hosted BBS shows while there is nothing to play yet (plan
 * §6.1): nobody owns the server, no season exists, or a large galaxy is
 * still being generated. It stands in for the sign-in screen (unclaimed) and
 * for "Choose Your Galaxy — No seasons available" (no season, building),
 * which said the wrong thing in exactly these cases.
 *
 * The page keeps asking (hooks/useSetupPhase.ts) and swaps itself out when
 * the answer changes; there is nothing for a player to press but sign out.
 */
export const SetupPendingScreen: React.FC<{ phase: Exclude<SetupPhase, 'ready'>; onSignOut?: () => void }> = ({ phase, onSignOut }) => {
  const copy = COPY[phase];
  return (
    <LocalAuthShell title={copy.title} subtitle={copy.subtitle}>
      {phase === 'unclaimed' ? (
        <StatusBanner
          accent="info"
          emoji="🛠️"
          title="Are you the sysop?"
          detail="Open /admin/setup on this address and enter the setup code from the server log."
          style={form.banner}
          testID="setup-pending-sysop-hint"
        />
      ) : null}
      <Text style={form.note} testID={`setup-pending-${phase}`}>
        {phase === 'building' ? 'Building…' : 'Nothing to do here yet.'}
      </Text>
      {onSignOut ? <Button label="Sign out" tone="ghost" onPress={onSignOut} style={form.button} testID="setup-pending-sign-out" /> : null}
    </LocalAuthShell>
  );
};
