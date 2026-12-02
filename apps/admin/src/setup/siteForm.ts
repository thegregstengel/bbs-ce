/**
 * The BBS's own settings as a form (wizard step 2 and the Site page): what
 * the fields hold, what is sent to `admin.config.set`, and which field each
 * complaint belongs to.
 *
 * The value written is the whole `site` object — `{ name, sysopContact, motd,
 * signUp, inviteCode }` — at `scope: "global"`, `key: "site"`. The rules are
 * @bbs/domain's `validateSiteConfig`, the function the server runs before the
 * write; it is called here first, so a problem shows next to its field
 * without a round trip, and the server's own answer (the same sentences) is
 * sorted onto the fields the same way.
 *
 * Pure, apart from `generateInviteCode`, which takes its random bytes as a
 * parameter.
 */
import { DEFAULT_SITE_CONFIG, validateSiteConfig, type SiteConfig } from "@bbs/domain";

export const SITE_SCOPE = "global";
export const SITE_KEY = "site";

export type SiteField = keyof SiteConfig;
export const SITE_FIELDS: readonly SiteField[] = ["name", "sysopContact", "motd", "signUp", "inviteCode"];

export type SiteProblems = Partial<Record<SiteField, string>> & { form?: string };

/** What the wizard offers before the sysop has typed anything. */
export const WIZARD_SITE_DEFAULTS: Pick<SiteConfig, "motd"> = {
  motd: "Welcome aboard, captain.",
};

/** The fields as the form first shows them: the stored settings, with the wizard's suggestions in the gaps. */
export function initialSiteFields(stored: SiteConfig, forWizard: boolean): SiteConfig {
  if (!forWizard) return { ...stored };
  return { ...stored, motd: stored.motd === "" ? WIZARD_SITE_DEFAULTS.motd : stored.motd };
}

/** The value to store: what was typed, minus the spaces around it. An unused invite code is kept for later. */
export function sitePayload(fields: SiteConfig): SiteConfig {
  return {
    name: fields.name.trim(),
    sysopContact: fields.sysopContact.trim(),
    motd: fields.motd.trim(),
    signUp: fields.signUp,
    inviteCode: fields.inviteCode.trim(),
  };
}

/** `site: inviteCode is required when …` → the field it is about, and the sentence without the prefix. */
function sortOntoFields(lines: string[]): SiteProblems {
  const problems: SiteProblems = {};
  const rest: string[] = [];
  for (const line of lines) {
    const match = /^site: (\w+) (.+)$/.exec(line.trim());
    const field = match && (SITE_FIELDS as readonly string[]).includes(match[1] as string) ? (match[1] as SiteField) : null;
    if (field && match) {
      // The first complaint about a field is the one shown.
      if (problems[field] === undefined) problems[field] = sentence(field, match[2] as string);
    } else if (line.trim().length > 0) {
      rest.push(line.trim());
    }
  }
  if (rest.length > 0) problems.form = rest.join(" ");
  return problems;
}

const FIELD_LABEL: Record<SiteField, string> = {
  name: "The name",
  sysopContact: "The contact",
  motd: "The message of the day",
  signUp: "The sign-up setting",
  inviteCode: "The invite code",
};

function sentence(field: SiteField, rest: string): string {
  if (field === "inviteCode" && rest.startsWith("is required")) return "Choose an invite code, or press Generate.";
  return `${FIELD_LABEL[field]} ${rest}.`;
}

/** Check a payload with the server's own validator. Empty = good to send. */
export function siteProblems(payload: SiteConfig): SiteProblems {
  return sortOntoFields(validateSiteConfig(payload));
}

/** The server refused the write: its message is the validator's lines joined by newlines. */
export function siteProblemsFromServer(message: string): SiteProblems {
  const problems = sortOntoFields(message.split("\n"));
  return Object.keys(problems).length > 0 ? problems : { form: message };
}

export function hasProblems(problems: SiteProblems): boolean {
  return Object.keys(problems).length > 0;
}

/**
 * Capital letters and digits that are not mistaken for each other when read
 * aloud or copied by hand: no I or O, no 0 or 1. Exactly 32 of them, so one
 * random byte maps onto one character with no bias (256 = 8 × 32).
 */
export const INVITE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Characters in a generated code, before the dashes: 16 × 5 bits = 80 bits. */
export const GENERATED_INVITE_CODE_LENGTH = 16;

/** A code good enough to hand out: `XXXX-XXXX-XXXX-XXXX`. `random` is `GENERATED_INVITE_CODE_LENGTH` random bytes. */
export function generateInviteCode(random: Uint8Array): string {
  if (random.length < GENERATED_INVITE_CODE_LENGTH) throw new Error("generateInviteCode: not enough random bytes");
  let out = "";
  for (let i = 0; i < GENERATED_INVITE_CODE_LENGTH; i++) {
    if (i > 0 && i % 4 === 0) out += "-";
    out += INVITE_CODE_ALPHABET[(random[i] as number) % INVITE_CODE_ALPHABET.length];
  }
  return out;
}

export { DEFAULT_SITE_CONFIG };
export type { SiteConfig };
