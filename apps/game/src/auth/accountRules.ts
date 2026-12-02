/**
 * The rules a NEW built-in account must pass — ONE copy, used by every path
 * that creates one: `auth.signUp`, the first-owner claim (`setup.claim`) and
 * the unattended sysop account (selfhost/unattended.ts).
 *
 * Each function answers with the sentence a form can show, or null when the
 * value is fine. Nothing here is secret-dependent, so these run before any
 * password is hashed or any code is compared.
 */
import {
  LOGIN_NAME_MAX_LENGTH,
  LOGIN_NAME_MIN_LENGTH,
  LOGIN_NAME_PATTERN,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  passwordLength,
} from "@bbs/contracts";
import { containsProfanity } from "@bbs/domain";

export const LOGIN_NAME_RULE_MESSAGE = `Login name must be ${LOGIN_NAME_MIN_LENGTH}-${LOGIN_NAME_MAX_LENGTH} characters: letters, digits, "_" or "-".`;
export const LOGIN_NAME_SCREENED_MESSAGE = "That login name isn't allowed. Please choose another.";
export const PASSWORD_RULE_MESSAGE = `Password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters.`;

/**
 * The login-name screen: the SAME denylist every player-chosen name passes
 * (`meta_social.profanityDenylist`, via @bbs/domain's `containsProfanity`).
 * Checked a second time with `_` and `-` removed, since a login name — unlike
 * a captain name — may contain them.
 */
function isScreenedOut(loginName: string, denylist: string[]): boolean {
  return containsProfanity(loginName, denylist) || containsProfanity(loginName.replace(/[_-]/g, ""), denylist);
}

/** Its shape. `loginName` is already normalised (`normalizeLoginName`). */
export function loginNameShapeProblem(loginName: string): string | null {
  return LOGIN_NAME_PATTERN.test(loginName) ? null : LOGIN_NAME_RULE_MESSAGE;
}

/** The denylist screen, for a name whose shape is fine. */
export function loginNameScreenProblem(loginName: string, denylist: string[]): string | null {
  return isScreenedOut(loginName, denylist) ? LOGIN_NAME_SCREENED_MESSAGE : null;
}

/** Both, shape first. */
export function loginNameProblem(loginName: string, denylist: string[]): string | null {
  return loginNameShapeProblem(loginName) ?? loginNameScreenProblem(loginName, denylist);
}

/** The one password rule: its length (no composition rules — plan §4.2). */
export function passwordProblem(password: string): string | null {
  const length = passwordLength(password);
  return length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH ? PASSWORD_RULE_MESSAGE : null;
}
