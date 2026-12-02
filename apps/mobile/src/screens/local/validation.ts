/**
 * What the built-in-accounts forms check before they ask the server.
 *
 * The server is the judge (routers/auth.ts, player.bootstrap); these checks
 * only save a round trip and say the same things in the same words. Every
 * rule is read from the one copy:
 *   - lengths: `auth.methods` (what THIS server enforces), falling back to
 *     the contract's constants when it could not be asked;
 *   - the login-name alphabet and normalisation: @bbs/contracts/schemas;
 *   - the captain-name rule: @bbs/domain's `validateHandle`.
 * What cannot be checked here — a taken login name, a screened name — comes
 * back from the server as a sentence, and the forms show it.
 *
 * Pure.
 */
import {
  LOGIN_NAME_MAX_LENGTH,
  LOGIN_NAME_MIN_LENGTH,
  LOGIN_NAME_PATTERN,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  normalizeLoginName,
  passwordLength,
} from "@bbs/contracts/schemas";
import { HANDLE_MAX_LENGTH, HANDLE_MIN_LENGTH, validateHandle } from "@bbs/domain";

export interface AccountLimits {
  /** Whether this server takes new accounts at all. */
  signUp: boolean;
  loginName: { minLength: number; maxLength: number };
  password: { minLength: number; maxLength: number };
  /**
   * Present (and true) only when sign-up needs the sysop's invite code
   * (`auth.methods` says so). Absent otherwise.
   */
  inviteCodeRequired?: true;
}

/** The contract's own numbers — used until (or unless) `auth.methods` answers. */
export const DEFAULT_ACCOUNT_LIMITS: AccountLimits = {
  signUp: true,
  loginName: { minLength: LOGIN_NAME_MIN_LENGTH, maxLength: LOGIN_NAME_MAX_LENGTH },
  password: { minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH },
};

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Read `auth.methods().local` defensively; anything unusable falls back to the default. */
export function limitsFromMethods(local: unknown): AccountLimits {
  if (typeof local !== "object" || local === null) return DEFAULT_ACCOUNT_LIMITS;
  const source = local as {
    signUp?: unknown;
    loginName?: Record<string, unknown>;
    password?: Record<string, unknown>;
    inviteCodeRequired?: unknown;
  };
  const range = (raw: Record<string, unknown> | undefined, fallback: { minLength: number; maxLength: number }) =>
    raw && positiveInt(raw.minLength) && positiveInt(raw.maxLength) && raw.minLength <= raw.maxLength
      ? { minLength: raw.minLength, maxLength: raw.maxLength }
      : fallback;
  return {
    signUp: source.signUp !== false,
    loginName: range(source.loginName, DEFAULT_ACCOUNT_LIMITS.loginName),
    password: range(source.password, DEFAULT_ACCOUNT_LIMITS.password),
    // Only a literal `true` asks for a code.
    ...(source.inviteCodeRequired === true ? { inviteCodeRequired: true as const } : {}),
  };
}

export type Checked = { ok: true; value: string } | { ok: false; message: string };

/** The login name as the server will store it, or why it cannot be one. */
export function checkLoginName(raw: string, limits: AccountLimits): Checked {
  const value = normalizeLoginName(raw);
  const { minLength, maxLength } = limits.loginName;
  if (value.length === 0) return { ok: false, message: "Choose a login name." };
  if (value.length < minLength || value.length > maxLength || !LOGIN_NAME_PATTERN.test(value)) {
    return { ok: false, message: `Login name must be ${minLength}-${maxLength} characters: letters, digits, "_" or "-".` };
  }
  return { ok: true, value };
}

/** A new password: long enough, not too long, typed the same twice. */
export function checkNewPassword(password: string, confirmation: string, limits: AccountLimits): Checked {
  const { minLength, maxLength } = limits.password;
  const length = passwordLength(password);
  if (length === 0) return { ok: false, message: "Choose a password." };
  if (length < minLength || length > maxLength) {
    return { ok: false, message: `Password must be ${minLength}-${maxLength} characters.` };
  }
  if (password !== confirmation) return { ok: false, message: "The two passwords do not match." };
  return { ok: true, value: password };
}

/** The invite code as typed, without the spaces a paste brings along. Never empty. */
export function checkInviteCode(raw: string): Checked {
  const value = raw.trim();
  return value.length === 0 ? { ok: false, message: "Enter the invite code the sysop gave you." } : { ok: true, value };
}

/**
 * A reset code as typed. Deliberately NOT checked for shape: the server
 * forgives case, spaces, dashes and look-alike letters, and answers every
 * code that does not work the same way — a stricter check here would both
 * refuse codes the server takes and say more than the server does. Only
 * "nothing was typed" is caught, and the contract's payload cap (64).
 */
export function checkResetCode(raw: string): Checked {
  const value = raw.trim();
  if (value.length === 0) return { ok: false, message: "Enter the reset code the sysop gave you." };
  return { ok: true, value: value.slice(0, 64) };
}

/** The captain name in its stored form, or the rule it breaks. */
export function checkCaptainName(raw: string): Checked {
  if (raw.trim().length === 0) return { ok: false, message: "Choose a captain name." };
  const result = validateHandle(raw, { min: HANDLE_MIN_LENGTH, max: HANDLE_MAX_LENGTH, label: "Captain name" });
  return result.ok ? { ok: true, value: result.handle } : { ok: false, message: result.reason };
}
