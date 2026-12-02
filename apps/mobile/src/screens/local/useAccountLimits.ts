import { useEffect, useState } from 'react';
import { localAuthApi } from '../../../services/auth/localWebAuth';
import { DEFAULT_ACCOUNT_LIMITS, limitsFromMethods, type AccountLimits } from './validation';

/**
 * What this server allows for built-in accounts (`auth.methods`): whether
 * sign-up is open, and the login-name and password lengths.
 *
 * Asked once per page. Until it answers — and if it cannot be asked — the
 * forms use the contract's own numbers; the server checks again anyway.
 */
let asked: Promise<AccountLimits> | null = null;

function ask(): Promise<AccountLimits> {
  if (!asked) {
    asked = localAuthApi()
      .methods()
      .then((methods) => limitsFromMethods(methods.local))
      .catch(() => {
        asked = null; // let the next screen try again
        return DEFAULT_ACCOUNT_LIMITS;
      });
  }
  return asked;
}

/**
 * Forget the answer, so the next screen asks again — for the one moment it
 * is known to have changed under an open page: a BBS that was being set up
 * (and took no sign-ups) has just been claimed.
 */
export function forgetAccountLimits(): void {
  asked = null;
}

export function useAccountLimits(): AccountLimits {
  const [limits, setLimits] = useState<AccountLimits>(DEFAULT_ACCOUNT_LIMITS);
  useEffect(() => {
    let alive = true;
    void ask().then((value) => {
      if (alive) setLimits(value);
    });
    return () => {
      alive = false;
    };
  }, []);
  return limits;
}
