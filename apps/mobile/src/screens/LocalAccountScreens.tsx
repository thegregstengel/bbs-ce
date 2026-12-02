import React from 'react';

/**
 * The built-in-accounts screens — NATIVE placeholder. The web build resolves
 * `LocalAccountScreens.web.tsx` instead.
 *
 * Built-in accounts (login name + password on a self-hosted BBS) are a web
 * feature: on native the account system is always Firebase
 * (`services/auth/index.ts`), so App.tsx never renders these. They exist so
 * the one App.tsx compiles for both platforms without pulling the local
 * screens, or the code behind them, into the Android bundle.
 */
export const LocalSignedOutScreens: React.FC = () => null;

export const LocalCaptainSetupScreen: React.FC = () => null;

/** Never rendered on native: `useSetupPhase()` is always null off a self-hosted page. */
export const LocalSetupPendingScreen: React.FC<{ phase: 'unclaimed' | 'noSeason' | 'building'; onSignOut: () => void }> = () => null;
