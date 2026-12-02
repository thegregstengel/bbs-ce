/**
 * What the account forms say when the server refuses them
 * (screens/local/formErrors.ts), the reset-code check, the signed-out notice,
 * and two lines held by reading source: every local form that takes a
 * password shows the plain-HTTP warning, and none of it reaches Android.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LocalAuthError } from "../../../../services/auth/localAuthApi";
import {
  SESSION_ENDED_MESSAGE,
  clearSessionEndedNotice,
  noteSessionEnded,
  sessionEndedNotice,
} from "../../../../services/auth/sessionEndedNotice";
import {
  BUSY_COOLDOWN_MS,
  LOCKOUT_HINT,
  LOCKOUT_HINT_AFTER,
  RATE_LIMITED_COOLDOWN_MS,
  RATE_LIMITED_MESSAGE,
  RESET_CODE_FAILED_MESSAGE,
  changePasswordError,
  changePasswordProblem,
  cooldownAfter,
  isWrongCredentials,
  resetCodeError,
  shouldShowLockoutHint,
  signInErrorText,
} from "../formErrors";
import { DEFAULT_ACCOUNT_LIMITS, checkNewPassword, checkResetCode } from "../validation";

const wrong = new LocalAuthError("unauthorized", "Wrong login name or password.", "UNAUTHORIZED");
const disabled = new LocalAuthError("forbidden", "This account has been disabled.", "FORBIDDEN");
/** The address limiter's 429: not a tRPC error, so no code. */
const limited = new LocalAuthError("rateLimited", "Too many attempts. Please wait a moment and try again.");
const busy = new LocalAuthError("rateLimited", "The server is busy signing people in. Try again in a moment.", "TOO_MANY_REQUESTS");
const offline = new LocalAuthError("network", "Could not reach the server. Check your connection and try again.");

describe("sign-in", () => {
  it("wrong credentials and a disabled account show the server's own sentence", () => {
    expect(signInErrorText(wrong)).toBe("Wrong login name or password.");
    expect(signInErrorText(disabled)).toBe("This account has been disabled.");
    expect(signInErrorText(offline)).toBe(offline.message);
    expect(signInErrorText(new Error("x"))).toBe("Sign in failed. Please try again.");
  });

  it("the limiter says wait a minute; the busy answer is the server's sentence", () => {
    expect(signInErrorText(limited)).toBe(RATE_LIMITED_MESSAGE);
    expect(RATE_LIMITED_MESSAGE).toMatch(/wait a minute/i);
    expect(signInErrorText(busy)).toBe("The server is busy signing people in. Try again in a moment.");
  });

  it("only the server's wrong-credentials answer counts as a wrong attempt", () => {
    expect(isWrongCredentials(wrong)).toBe(true);
    for (const other of [disabled, limited, busy, offline, new Error("x")]) expect(isWrongCredentials(other)).toBe(false);
  });

  it("the lockout hint appears after a few wrong attempts in a row — and never says the account IS locked", () => {
    expect(LOCKOUT_HINT_AFTER).toBe(3);
    expect([0, 1, 2, 3, 4, 9].map(shouldShowLockoutHint)).toEqual([false, false, false, true, true, true]);
    expect(LOCKOUT_HINT).toBe(
      "After several wrong attempts an account is locked for up to 15 minutes; a sysop can issue a reset code.",
    );
    expect(LOCKOUT_HINT).not.toMatch(/your account (is|has been) locked/i);
  });
});

describe("slowing down", () => {
  it("a form stays off for a minute after the limiter, a few seconds after the busy answer, and not at all otherwise", () => {
    expect(cooldownAfter(limited)).toBe(RATE_LIMITED_COOLDOWN_MS);
    expect(RATE_LIMITED_COOLDOWN_MS).toBe(60_000);
    expect(cooldownAfter(busy)).toBe(BUSY_COOLDOWN_MS);
    for (const other of [wrong, disabled, offline, new Error("x"), null]) expect(cooldownAfter(other)).toBe(0);
  });
});

describe("redeeming a reset code", () => {
  it("every failed code is ONE honest sentence that does not guess which way it failed", () => {
    const serverSays = new LocalAuthError("unauthorized", "That reset code does not work for this login name. Ask the sysop for a new one.", "UNAUTHORIZED");
    expect(resetCodeError(serverSays)).toEqual({ field: null, message: RESET_CODE_FAILED_MESSAGE });
    expect(RESET_CODE_FAILED_MESSAGE).toBe(
      "That code didn't work. Check the login name and the code, or ask your sysop for a new one — codes expire after 24 hours and stop working after a few wrong tries.",
    );
    expect(RESET_CODE_FAILED_MESSAGE).not.toMatch(/expired\b(?! after)|already used|no such|unknown login|not found/i);
  });

  it("the new password's rule goes under the new-password field, in the server's words", () => {
    expect(resetCodeError(new LocalAuthError("invalid", "Password must be at least 10 characters.", "BAD_REQUEST"))).toEqual({
      field: "newPassword",
      message: "Password must be at least 10 characters.",
    });
  });

  it("rate limited → wait a minute; busy → the server's sentence; anything else → its message", () => {
    expect(resetCodeError(limited)).toEqual({ field: null, message: RATE_LIMITED_MESSAGE });
    expect(resetCodeError(busy)).toEqual({ field: null, message: busy.message });
    expect(resetCodeError(offline)).toEqual({ field: null, message: offline.message });
    expect(resetCodeError(new Error("x")).field).toBeNull();
  });

  it("the code is NOT validated here: whatever was typed is sent, trimmed; only an empty box is caught", () => {
    expect(checkResetCode("")).toEqual({ ok: false, message: "Enter the reset code the sysop gave you." });
    expect(checkResetCode("   ")).toMatchObject({ ok: false });
    for (const typed of ["K7QF-2MXD-9HTR-4WPA", "k7qf 2mxd 9htr 4wpa", "k7qf2mxd9htr4wpa", "KIQF-2MXD-9HTR-4WPO", "short", "!!!"]) {
      expect(checkResetCode(typed)).toEqual({ ok: true, value: typed });
    }
    expect(checkResetCode("  k7qf 2mxd 9htr 4wpa \n")).toEqual({ ok: true, value: "k7qf 2mxd 9htr 4wpa" });
    // The contract caps the field at 64; the form's box does too.
    expect((checkResetCode("x".repeat(80)) as { value: string }).value).toHaveLength(64);
  });

  it("the new password is held to the same rule as at sign-up", () => {
    expect(checkNewPassword("short", "short", DEFAULT_ACCOUNT_LIMITS)).toMatchObject({ ok: false });
    expect(checkNewPassword("long enough now", "different entirely", DEFAULT_ACCOUNT_LIMITS)).toEqual({ ok: false, message: "The two passwords do not match." });
    expect(checkNewPassword("long enough now", "long enough now", DEFAULT_ACCOUNT_LIMITS)).toEqual({ ok: true, value: "long enough now" });
  });
});

describe("changing the password", () => {
  it("a wrong current password is the server's sentence, under the current-password field", () => {
    expect(changePasswordError(new LocalAuthError("forbidden", "That is not your current password.", "FORBIDDEN"))).toEqual({
      field: "currentPassword",
      message: "That is not your current password.",
    });
  });

  it("the new password's rule goes under the new password; a dead session says signed out", () => {
    expect(changePasswordError(new LocalAuthError("invalid", "Password must be at least 10 characters.", "BAD_REQUEST")).field).toBe("newPassword");
    expect(changePasswordError(new LocalAuthError("unauthorized", "x", "UNAUTHORIZED"))).toEqual({
      field: null,
      message: "You have been signed out. Please sign in again.",
    });
    expect(changePasswordError(limited).message).toBe(RATE_LIMITED_MESSAGE);
    expect(changePasswordError(busy).message).toBe(busy.message);
    expect(changePasswordError(new Error("x")).field).toBeNull();
  });

  it("before asking: a current password must be typed, and the new one must differ", () => {
    expect(changePasswordProblem("", "anything-at-all")).toEqual({ field: "currentPassword", message: "Enter your current password." });
    expect(changePasswordProblem("same-password-1", "same-password-1")?.field).toBe("newPassword");
    expect(changePasswordProblem("old-password-1", "new-password-2")).toBeNull();
  });
});

describe("the signed-out notice", () => {
  afterEach(clearSessionEndedNotice);

  it("is empty until the server ends a session, then is the calm sentence", () => {
    expect(sessionEndedNotice()).toBeNull();
    noteSessionEnded();
    expect(sessionEndedNotice()).toBe("You have been signed out. Please sign in again.");
    expect(SESSION_ENDED_MESSAGE).toBe("You have been signed out. Please sign in again.");
  });

  it("adds the server's reason when it gave one worth repeating", () => {
    noteSessionEnded("This account has been disabled.");
    expect(sessionEndedNotice()).toBe("You have been signed out. Please sign in again. This account has been disabled.");
    noteSessionEnded("  ");
    expect(sessionEndedNotice()).toBe(SESSION_ENDED_MESSAGE);
  });

  it("is cleared when somebody signs in", () => {
    noteSessionEnded();
    clearSessionEndedNotice();
    expect(sessionEndedNotice()).toBeNull();
  });
});

describe("read from source", () => {
  const MOBILE_ROOT = join(__dirname, "..", "..", "..", "..");
  const LOCAL = join(MOBILE_ROOT, "src", "screens", "local");
  const SETTINGS = join(MOBILE_ROOT, "src", "components", "settings");
  const read = (path: string) => readFileSync(path, "utf8");

  it("every built-in-accounts form that takes a password shows the plain-HTTP warning", () => {
    const forms = readdirSync(LOCAL)
      .filter((name) => name.endsWith(".tsx"))
      .map((name) => join(LOCAL, name))
      .concat(join(SETTINGS, "LocalAccountSection.web.tsx"))
      .filter((file) => read(file).includes("secureTextEntry"));
    expect(forms.map((file) => file.slice(MOBILE_ROOT.length + 1)).sort()).toEqual([
      "src/components/settings/LocalAccountSection.web.tsx",
      "src/screens/local/LocalResetPasswordScreen.tsx",
      "src/screens/local/LocalSignInScreen.tsx",
      "src/screens/local/LocalSignUpScreen.tsx",
    ]);
    for (const file of forms) {
      // Inside the shell (which renders the warning), or rendering it itself.
      expect(read(file), file).toMatch(/<LocalAuthShell[\s>]|<PlainHttpWarning[\s/]/);
    }
    const shell = read(join(LOCAL, "LocalAuthShell.tsx"));
    expect(shell.slice(shell.indexOf("export const LocalAuthShell"), shell.indexOf("export const PlainHttpWarning"))).toContain("<PlainHttpWarning />");
    expect(shell).toContain('testID="plain-http-warning"');
  });

  it("the Settings form is web-only: native resolves a placeholder that imports nothing but React", () => {
    const native = read(join(SETTINGS, "LocalAccountSection.tsx"));
    expect([...native.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1])).toEqual(["react"]);
    expect(native).toContain("=> null");
  });

  it("ProfilePanel renders it only in local mode, and its Firebase password row is as it was", () => {
    const panel = read(join(SETTINGS, "ProfilePanel.tsx"));
    expect(panel).toContain("{authFacade.mode === 'local' ? <LocalAccountSection /> : null}");
    expect(panel.match(/LocalAccountSection/g)).toHaveLength(3); // the import (name + path) and the one place it is rendered
    // The Firebase reset-email row, word for word.
    expect(panel).toContain("await authFacade.sendPasswordResetEmail(email);");
    expect(panel).toContain(`<Row
                title="Change Password"
                detail="Sends a password-reset link to your email"
                action={{ label: 'Update', onPress: () => void sendReset(), tone: 'ghost' }}
              />`);
  });

  it("the invite-code stopgap is gone", () => {
    const authDir = join(MOBILE_ROOT, "services", "auth");
    expect(readdirSync(authDir)).not.toContain("signUpInvite.ts");
    expect(read(join(authDir, "localWebAuth.ts"))).not.toMatch(/signUpInvite|withInviteCode/);
    expect(read(join(LOCAL, "LocalSignUpScreen.tsx"))).not.toMatch(/signUpInvite|setPendingInviteCode/);
  });

  it("the sign-up screen says the login name is permanent and is not the captain name", () => {
    const signUp = read(join(LOCAL, "LocalSignUpScreen.tsx"));
    expect(signUp).toMatch(/not your captain name/);
    expect(signUp).toMatch(/It is permanent/);
  });
});
