/**
 * The `site` settings — what a BBS says about itself, and who may sign up
 * (self-contained BBS plan §4.2, §6.2).
 *
 *   name          the BBS's own name ("Rusty Nebula BBS")
 *   sysopContact  how to reach the sysop — free text shown to players
 *   motd          message of the day
 *   signUp        `open`   anyone may create an account
 *                 `code`   only with the invite code below
 *                 `closed` nobody
 *   inviteCode    the code a new player must type when `signUp` is `code`
 *
 * A GLOBAL, defaults-fallback `game_config` key (accounts and the BBS's name
 * belong to the server, not to a galaxy): with no row stored, everything is
 * empty and sign-up is open, which is exactly how built-in accounts behaved
 * before this setting existed. Read through `getSiteConfig` in @bbs/jobs.
 *
 * THE INVITE CODE IS THE ONE SECRET-ISH FIELD. It is stored in clear, because
 * the sysop has to be able to read it back to hand it out, and it is only as
 * secret as "everyone the sysop invited knows it". What keeps it out of the
 * wrong hands is who may READ it: `publicSiteInfo` (the public `site.info`
 * answer) never carries it, and `redactSiteConfig` is what console roles
 * below admin and the audit log are shown.
 *
 * PURE: shapes, defaults, the validator and the two projections.
 */

export const SIGN_UP_POLICIES = ["open", "code", "closed"] as const;
export type SignUpPolicy = (typeof SIGN_UP_POLICIES)[number];

export interface SiteConfig {
  /** Empty = the BBS has not been named; clients say "this BBS". */
  name: string;
  /** Empty = not given; clients say "contact your sysop". */
  sysopContact: string;
  /** Empty = no message. May span lines. */
  motd: string;
  signUp: SignUpPolicy;
  /** Required when `signUp` is `code`; otherwise it may be kept for later or left empty. */
  inviteCode: string;
}

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  name: "",
  sysopContact: "",
  motd: "",
  signUp: "open",
  inviteCode: "",
};

export const SITE_NAME_MAX_LENGTH = 60;
export const SITE_SYSOP_CONTACT_MAX_LENGTH = 200;
export const SITE_MOTD_MAX_LENGTH = 500;
export const INVITE_CODE_MIN_LENGTH = 6;
export const INVITE_CODE_MAX_LENGTH = 64;
/**
 * An invite code is something people type and paste into chats: printable
 * ASCII with no spaces, so there is no invisible character to get wrong.
 * Compared exactly (case matters).
 */
export const INVITE_CODE_PATTERN = /^[\x21-\x7e]{6,64}$/;

/** C0 controls, DEL and the C1 controls — never wanted in text a client will display. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
/** The same, except that a message of the day may contain line breaks. */
const CONTROL_CHARS_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

function textErrors(field: string, value: unknown, maxLength: number, forbidden: RegExp): string[] {
  if (typeof value !== "string") return [`site: ${field} must be a string`];
  const errors: string[] = [];
  if (value.length > maxLength) errors.push(`site: ${field} must be at most ${maxLength} characters`);
  if (forbidden.test(value)) errors.push(`site: ${field} must not contain control characters`);
  if (value !== value.trim()) errors.push(`site: ${field} must not start or end with a space`);
  return errors;
}

/** Stored rows may be partial (and predate later fields): the stored value wins, field by field. */
export function mergeStoredSiteConfig(stored: Partial<SiteConfig>): SiteConfig {
  return { ...DEFAULT_SITE_CONFIG, ...stored };
}

export function validateSiteConfig(config: SiteConfig): string[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) return ["site: config must be an object"];
  const errors = [
    ...textErrors("name", config.name, SITE_NAME_MAX_LENGTH, CONTROL_CHARS),
    ...textErrors("sysopContact", config.sysopContact, SITE_SYSOP_CONTACT_MAX_LENGTH, CONTROL_CHARS),
    ...textErrors("motd", config.motd, SITE_MOTD_MAX_LENGTH, CONTROL_CHARS_EXCEPT_NEWLINE),
  ];
  if (!SIGN_UP_POLICIES.includes(config.signUp)) {
    errors.push(`site: signUp must be one of ${SIGN_UP_POLICIES.join(", ")}`);
  }
  if (typeof config.inviteCode !== "string") {
    errors.push("site: inviteCode must be a string");
  } else if (config.inviteCode !== "" && !INVITE_CODE_PATTERN.test(config.inviteCode)) {
    errors.push(
      `site: inviteCode must be ${INVITE_CODE_MIN_LENGTH}-${INVITE_CODE_MAX_LENGTH} letters, digits or symbols, with no spaces`
    );
  } else if (config.signUp === "code" && config.inviteCode === "") {
    // Without this a `code` policy with no code would be a closed door that says "enter the code".
    errors.push('site: inviteCode is required when signUp is "code"');
  }
  return errors;
}

/** What anyone may know about a BBS — the answer of the public `site.info` query. */
export interface PublicSiteInfo {
  name: string | null;
  sysopContact: string | null;
  motd: string | null;
  signUp: SignUpPolicy;
}

/** What the hosted game (not self-hosted) answers: fixed, and read from nowhere. */
export const OFFICIAL_SITE_INFO: PublicSiteInfo = Object.freeze({
  name: "Big Bang Smugglers",
  sysopContact: null,
  motd: null,
  signUp: "open",
});

/**
 * The public projection. Built field by field ON PURPOSE: a field added to
 * `SiteConfig` later does not become public by being forgotten here.
 */
export function publicSiteInfo(config: SiteConfig): PublicSiteInfo {
  return {
    name: config.name === "" ? null : config.name,
    sysopContact: config.sysopContact === "" ? null : config.sysopContact,
    motd: config.motd === "" ? null : config.motd,
    signUp: config.signUp,
  };
}

/** What stands in for an invite code wherever the code itself must not be shown. */
export const INVITE_CODE_REDACTED = "[hidden]";

/**
 * A stored `site` value with the invite code blanked — for console roles
 * below admin and for the audit log. Says WHETHER a code is set, not what it
 * is. Anything that is not an object with a non-empty `inviteCode` string is
 * returned as it came (there is nothing to hide in it).
 */
export function redactSiteConfig(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const inviteCode = (value as { inviteCode?: unknown }).inviteCode;
  if (typeof inviteCode !== "string" || inviteCode === "") return value;
  return { ...value, inviteCode: INVITE_CODE_REDACTED };
}
