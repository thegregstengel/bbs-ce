/**
 * Signup screening — the disposable-email blocklist.
 *
 * v1 enforced this in a Firebase `beforeUserCreated` blocking trigger
 * (`functions/src/auth/validateNewUserV1.ts`). That trigger died with the
 * legacy project on 2026-08-02 (prod Auth now reports `blockingFunctions:
 * {}`), so the list lives here and `player.bootstrap` is the one gate.
 *
 * PURE: the list + the decision. The season override rides the `signup`
 * game_config through the usual defaults-fallback accessor, so a live galaxy
 * can extend (or un-block) a domain without a deploy.
 */

/** The v1 curated set of high-abuse throwaway providers, ported verbatim. */
export const DEFAULT_DISPOSABLE_EMAIL_DOMAINS: readonly string[] = [
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamail.de",
  "grr.la",
  "guerrillamailblock.com",
  "tempmail.com",
  "temp-mail.org",
  "temp-mail.io",
  "throwaway.email",
  "throwaway.com",
  "fakeinbox.com",
  "sharklasers.com",
  "guerrillamail.info",
  "spam4.me",
  "yopmail.com",
  "yopmail.fr",
  "dispostable.com",
  "maildrop.cc",
  "mailnesia.com",
  "tempail.com",
  "trashmail.com",
  "trashmail.me",
  "trashmail.net",
  "10minutemail.com",
  "10minutemail.net",
  "minutemail.com",
  "getairmail.com",
  "mohmal.com",
  "getnada.com",
  "emailondeck.com",
  "burnermail.io",
  "discard.email",
  "mailcatch.com",
  "mytemp.email",
  "tempr.email",
  "harakirimail.com",
  "tmail.ws",
  "tempmailo.com",
  "tmpmail.net",
  "tmpmail.org",
  "moakt.co",
  "moakt.ws",
  "spamgourmet.com",
  "safetymail.info",
];

export interface SignupConfig {
  /**
   * The blocklist. Setting this REPLACES the shipped defaults — use
   * `extraDisposableEmailDomains` to add a domain without re-pasting 45.
   */
  disposableEmailDomains: string[];
  /** Additive: always blocked, on top of the list above. */
  extraDisposableEmailDomains?: string[];
  /** Escape hatch: never blocked, even if it appears in either list above. */
  allowedEmailDomains?: string[];
}

export const DEFAULT_SIGNUP_CONFIG: SignupConfig = {
  disposableEmailDomains: [...DEFAULT_DISPOSABLE_EMAIL_DOMAINS],
};

function domainListErrors(field: string, list: unknown): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return [`signup: ${field} must be an array of domains`];
  const errors: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      errors.push(`signup: ${field} entries must be non-empty strings (got ${JSON.stringify(entry)})`);
      continue;
    }
    if (entry.includes("@") || entry !== entry.trim().toLowerCase()) {
      errors.push(`signup: ${field} entries must be bare lower-case domains (got "${entry}")`);
    } else if (!entry.includes(".")) {
      errors.push(`signup: ${field} entries must contain a dot (got "${entry}")`);
    }
  }
  return errors;
}

export function validateSignupConfig(config: SignupConfig): string[] {
  if (!config || typeof config !== "object") return ["signup: config must be an object"];
  const errors = [
    ...domainListErrors("disposableEmailDomains", config.disposableEmailDomains),
    ...domainListErrors("extraDisposableEmailDomains", config.extraDisposableEmailDomains),
    ...domainListErrors("allowedEmailDomains", config.allowedEmailDomains),
  ];
  if (!Array.isArray(config.disposableEmailDomains)) errors.push("signup: disposableEmailDomains is required");
  return errors;
}

/**
 * The domain part of an address, lower-cased. `null` when the input isn't
 * shaped like an address at all (v1 rejected those too — see `isDisposableEmail`).
 */
export function emailDomain(email: string): string | null {
  const parts = email.trim().toLowerCase().split("@");
  if (parts.length !== 2) return null;
  const domain = parts[1];
  return domain && domain.length > 0 && parts[0]!.length > 0 ? domain : null;
}

/**
 * Is this address from a throwaway provider?
 *
 * Matches the domain exactly OR as a dot-suffix — `x.mailinator.com` is the
 * same provider as `mailinator.com`, and several of these hand out unlimited
 * subdomains. (v1 matched exactly; the suffix rule is the one deliberate
 * hardening in the port.) A malformed address counts as blocked: v1's
 * trigger rejected addresses it couldn't parse.
 */
export function isDisposableEmail(email: string, config: SignupConfig = DEFAULT_SIGNUP_CONFIG): boolean {
  const domain = emailDomain(email);
  if (!domain) return true;
  const allowed = new Set((config.allowedEmailDomains ?? []).map((d) => d.toLowerCase()));
  if (allowed.has(domain)) return false;
  const blocked = [...(config.disposableEmailDomains ?? []), ...(config.extraDisposableEmailDomains ?? [])].map((d) =>
    d.toLowerCase()
  );
  return blocked.some((b) => !allowed.has(b) && (domain === b || domain.endsWith(`.${b}`)));
}
