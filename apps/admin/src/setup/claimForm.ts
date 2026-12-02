/**
 * Step 1 of the setup wizard — the claim — without the form around it: what
 * is checked before the server is asked, what is sent, how the new owner ends
 * up signed in, and what each refusal says.
 *
 * THE RULES ARE NOT RESTATED HERE. Lengths come from `auth.methods` (what
 * THIS server enforces), falling back to the contract's constants; the
 * login-name alphabet and normalisation are the contract's; the captain-name
 * rule is @bbs/domain's `validateHandle` — the same sources, and the same
 * sentences, as the web client's sign-up form
 * (apps/mobile/src/screens/local/validation.ts). That file is not imported:
 * it lives among the web client's screens and would pull the console into
 * that folder's dependencies. The setup code is NOT checked here at all — the
 * server forgives case, spaces, dashes and look-alike letters, and a client
 * that second-guessed it would only get in the way.
 *
 * HOW THE OWNER IS SIGNED IN (built-in accounts). The claim answers a
 * session exactly as `auth.signIn` does, and the tempting thing is to keep
 * it. This does not. On a self-hosted BBS the console and the game client
 * share ONE refresh cookie, and every write of that cookie must happen under
 * the cross-tab lock (crossTab.ts) and be announced to the other tabs — or a
 * game tab open in the same browser keeps a different idea of who is signed
 * in, and the next two refreshes end the session for both. The only code
 * that takes that lock and makes that announcement is the auth facade. So:
 *
 *   1. claim with `refreshTransport: "body"` — the server sets NO cookie, and
 *      the session it returns is dropped on the floor (setupApi.ts does not
 *      even pass it on). Nothing the claim returned is kept anywhere.
 *   2. `auth.signInWithPassword(login, password)` on the facade — the same
 *      call the sign-in wall makes: under the lock, cookie set by the server,
 *      other tabs told.
 *
 * The cookie is therefore only ever written by the facade, which is the one
 * arrangement that cannot leave a console tab and a game tab disagreeing.
 * The cost is one extra sign-in (a second password hash, and a second call
 * against the address limit). If that sign-in fails (the limit, a dropped
 * connection) the server is claimed all the same: the page says so and the
 * ordinary sign-in wall takes over.
 *
 * Bring-your-own Firebase: the account already exists and is signed in; the
 * claim carries its bearer and only the code (and a captain name, if the
 * account has none). There is no session to adopt.
 */
import {
  LOGIN_NAME_MAX_LENGTH,
  LOGIN_NAME_MIN_LENGTH,
  LOGIN_NAME_PATTERN,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  normalizeLoginName,
  passwordLength,
  type AuthMethodsOutput,
} from "@bbs/contracts/schemas";
import { HANDLE_MAX_LENGTH, HANDLE_MIN_LENGTH, validateHandle } from "@bbs/domain";
import type { ConsoleAuth } from "../auth/types.js";
import { SetupApiError, type SetupApi } from "./setupApi.js";

export interface AccountLimits {
  loginName: { minLength: number; maxLength: number };
  password: { minLength: number; maxLength: number };
}

/** The contract's own numbers — used until (or unless) `auth.methods` answers. */
export const DEFAULT_ACCOUNT_LIMITS: AccountLimits = {
  loginName: { minLength: LOGIN_NAME_MIN_LENGTH, maxLength: LOGIN_NAME_MAX_LENGTH },
  password: { minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH },
};

function range(raw: unknown, fallback: { minLength: number; maxLength: number }) {
  const r = raw as { minLength?: unknown; maxLength?: unknown } | null | undefined;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;
  return r && ok(r.minLength) && ok(r.maxLength) && r.minLength <= r.maxLength ? { minLength: r.minLength, maxLength: r.maxLength } : fallback;
}

/** Read `auth.methods().local` defensively; anything unusable falls back to the contract's numbers. */
export function limitsFromMethods(methods: Pick<AuthMethodsOutput, "local"> | null | undefined): AccountLimits {
  const local = methods?.local;
  if (!local) return DEFAULT_ACCOUNT_LIMITS;
  return {
    loginName: range(local.loginName, DEFAULT_ACCOUNT_LIMITS.loginName),
    password: range(local.password, DEFAULT_ACCOUNT_LIMITS.password),
  };
}

export type ClaimField = "code" | "loginName" | "password" | "confirmation" | "captainName";
export type ClaimProblems = Partial<Record<ClaimField, string>>;

export interface LocalClaimFields {
  code: string;
  loginName: string;
  password: string;
  confirmation: string;
  captainName: string;
}

export type CheckedLocalClaim =
  | { ok: true; input: { code: string; loginName: string; password: string; captainName: string } }
  | { ok: false; problems: ClaimProblems };

/** What the form can know is wrong before asking. The setup code is only checked for being there. */
export function checkLocalClaim(fields: LocalClaimFields, limits: AccountLimits): CheckedLocalClaim {
  const problems: ClaimProblems = {};

  const code = fields.code.trim();
  if (code.length === 0) problems.code = "Enter the setup code from the server log.";

  const loginName = normalizeLoginName(fields.loginName);
  {
    const { minLength, maxLength } = limits.loginName;
    if (loginName.length === 0) problems.loginName = "Choose a login name.";
    else if (loginName.length < minLength || loginName.length > maxLength || !LOGIN_NAME_PATTERN.test(loginName)) {
      problems.loginName = `Login name must be ${minLength}-${maxLength} characters: letters, digits, "_" or "-".`;
    }
  }

  {
    const { minLength, maxLength } = limits.password;
    const length = passwordLength(fields.password);
    if (length === 0) problems.password = "Choose a password.";
    else if (length < minLength || length > maxLength) problems.password = `Password must be ${minLength}-${maxLength} characters.`;
    else if (fields.password !== fields.confirmation) problems.confirmation = "The two passwords do not match.";
  }

  const captain = checkCaptainName(fields.captainName);
  if (!captain.ok) problems.captainName = captain.message;

  if (Object.keys(problems).length > 0 || !captain.ok) return { ok: false, problems };
  return { ok: true, input: { code, loginName, password: fields.password, captainName: captain.value } };
}

export function checkCaptainName(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  if (raw.trim().length === 0) return { ok: false, message: "Choose a captain name." };
  const result = validateHandle(raw, { min: HANDLE_MIN_LENGTH, max: HANDLE_MAX_LENGTH, label: "Captain name" });
  return result.ok ? { ok: true, value: result.handle } : { ok: false, message: result.reason };
}

export interface FirebaseClaimFields {
  code: string;
  /** Optional: only an account that has never chosen a captain needs one. */
  captainName: string;
}

export type CheckedFirebaseClaim = { ok: true; input: { code: string; captainName?: string } } | { ok: false; problems: ClaimProblems };

export function checkFirebaseClaim(fields: FirebaseClaimFields): CheckedFirebaseClaim {
  const problems: ClaimProblems = {};
  const code = fields.code.trim();
  if (code.length === 0) problems.code = "Enter the setup code from the server log.";
  let captainName: string | undefined;
  if (fields.captainName.trim().length > 0) {
    const captain = checkCaptainName(fields.captainName);
    if (captain.ok) captainName = captain.value;
    else problems.captainName = captain.message;
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return { ok: true, input: { code, ...(captainName !== undefined ? { captainName } : {}) } };
}

/** What a refused claim says, and which field (if any) it is about. */
export interface ClaimRefusal {
  message: string;
  field: ClaimField | null;
  /**
   * The code was refused. The server gives ONE answer for a wrong code, a
   * used-up code and a server that already has an owner — the caller asks
   * `setup.status` again to learn whether it was the last of those.
   */
  codeRefused: boolean;
}

export function describeClaimError(error: unknown): ClaimRefusal {
  if (!(error instanceof SetupApiError)) {
    return { message: "Something went wrong. Please try again.", field: null, codeRefused: false };
  }
  switch (error.kind) {
    case "unauthorized":
      // Shown as the server worded it. Not guessed at.
      return { message: error.message, field: "code", codeRefused: true };
    case "conflict":
      return { message: error.message, field: "loginName", codeRefused: false };
    case "invalid":
      // A screened name, a password rule, a missing captain name: the server's sentence says which.
      return { message: error.message, field: null, codeRefused: false };
    case "rateLimited": {
      const wait =
        error.retryAfterSeconds !== null && error.retryAfterSeconds > 0
          ? `Wait ${error.retryAfterSeconds} second${error.retryAfterSeconds === 1 ? "" : "s"}, then try again.`
          : "Wait a minute, then try again.";
      // The server's own sentence when it is the "busy" answer; ours for the bare 429.
      const lead = error.message.endsWith(".") ? error.message : `${error.message}.`;
      return { message: /wait|moment/i.test(lead) ? lead : `${lead} ${wait}`, field: null, codeRefused: false };
    }
    case "absent":
      return { message: "This server has no setup step. Reload the page.", field: null, codeRefused: false };
    default:
      return { message: error.message, field: null, codeRefused: false };
  }
}

export type ClaimOutcome =
  /** Claimed, and the owner is signed in through the facade. */
  | { kind: "claimed" }
  /** Claimed, but the sign-in that follows did not go through: the sign-in wall takes over. */
  | { kind: "claimedSignInFailed"; message: string }
  /** Bring-your-own Firebase only: nobody is signed in, so there is nobody to make owner. */
  | { kind: "signInFirst" }
  | { kind: "refused"; refusal: ClaimRefusal };

export interface ClaimDeps {
  api: Pick<SetupApi, "claim">;
  auth: Pick<ConsoleAuth, "mode" | "currentUser" | "signInWithPassword" | "getIdToken" | "getAppCheckToken">;
}

/** Built-in accounts: claim, drop what came back, sign in through the facade. */
export async function claimWithNewAccount(
  { api, auth }: ClaimDeps,
  input: { code: string; loginName: string; password: string; captainName: string },
): Promise<ClaimOutcome> {
  try {
    // "body": the server sets no cookie. The returned session is not kept (see the header).
    await api.claim({ ...input, refreshTransport: "body" });
  } catch (error) {
    return { kind: "refused", refusal: describeClaimError(error) };
  }
  try {
    await auth.signInWithPassword(input.loginName, input.password);
  } catch (error) {
    const why = error instanceof Error && error.message ? ` (${error.message})` : "";
    return {
      kind: "claimedSignInFailed",
      message: `Your owner account "${input.loginName}" was created, but signing in did not go through${why}. Sign in below with the login name and password you just chose.`,
    };
  }
  return { kind: "claimed" };
}

/** Bring-your-own Firebase: the signed-in account becomes the owner. */
export async function claimAsSignedInAccount({ api, auth }: ClaimDeps, input: { code: string; captainName?: string }): Promise<ClaimOutcome> {
  if (!auth.currentUser) return { kind: "signInFirst" };
  let headers: Record<string, string>;
  try {
    const [token, appCheck] = await Promise.all([auth.getIdToken(), auth.getAppCheckToken()]);
    if (!token) return { kind: "signInFirst" };
    headers = { authorization: `Bearer ${token}`, ...(appCheck ? { "x-firebase-appcheck": appCheck } : {}) };
  } catch {
    return { kind: "refused", refusal: { message: "Could not confirm who is signed in. Sign in again, then enter the code.", field: null, codeRefused: false } };
  }
  try {
    await api.claim(input, headers);
  } catch (error) {
    return { kind: "refused", refusal: describeClaimError(error) };
  }
  return { kind: "claimed" };
}
