/**
 * Meta-social spec §1 — corp chat rules. Pure: limits as data, profanity
 * as an injectable denylist (config-editable per deployment; the default
 * is v1's proven 14-word list).
 */

import { normalizeHandle, validateHandle } from "./identity.js";

/**
 * Chat — ONE config block for every player-to-player text surface
 * (comms-hub proposal v0.3 §4): corp chat today, Galaxy posts (leg 4) and
 * Hails (leg 5) next. The spam gate is deliberately shared: burst +
 * sustained windows counted PER PLAYER ACROSS SURFACES, so switching
 * channels never resets it, and officers/moderators get no exemption.
 *
 * `enabled` is per surface: corp chat is live on prod today and stays on;
 * the new surfaces default OFF and are flipped per environment from the
 * console (§7 leg 8 — the prod ceremony). Defaults-fallback: a stored
 * `meta_social` row without a `chat` key reads as these values, so LIVE
 * galaxies need no paste. Read it through `chatConfig()`, never directly.
 */
export interface ChatConfig {
  enabled: { corp: boolean; galaxy: boolean; hails: boolean };
  /** Per surface. corp ≤ 500 = the corp_messages DB CHECK. */
  maxLength: { corp: number; galaxy: number; hails: number };
  /** Level gate for Galaxy posts and for STARTING a hail (replies + corp are ungated). */
  minLevelToPost: number;
  /** The ONE spam gate: N messages per window, per player, across surfaces. */
  burst: { messages: number; windowSeconds: number };
  sustained: { messages: number; windowSeconds: number };
  /** Second line behind the per-player gate: a whole channel's per-minute ceiling. */
  floodPerMinute: { corp: number; galaxy: number };
  linkPolicy: "block" | "allow";
  maxMentionsPerPost: number;
  reportAutoHideThreshold: number;
  /** Per surface: a row dies only when beyond the newest N AND older than `days`. */
  retention: {
    corp: { messages: number; days: number };
    galaxy: { messages: number; days: number };
    hails: { messages: number; days: number };
  };
}

export const DEFAULT_CHAT_CONFIG: ChatConfig = {
  enabled: { corp: true, galaxy: false, hails: false },
  maxLength: { corp: 500, galaxy: 280, hails: 280 },
  minLevelToPost: 5,
  burst: { messages: 3, windowSeconds: 10 },
  sustained: { messages: 30, windowSeconds: 600 },
  floodPerMinute: { corp: 30, galaxy: 60 },
  linkPolicy: "block",
  maxMentionsPerPost: 5,
  reportAutoHideThreshold: 3,
  retention: {
    corp: { messages: 500, days: 14 },
    galaxy: { messages: 1_000, days: 7 },
    hails: { messages: 200, days: 30 },
  },
};

/** Hard ceiling on corp bodies = the `corp_messages_body_len` CHECK; config may only tighten. */
export const CORP_MESSAGE_HARD_MAX_LENGTH = 500;

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/** THE read path for the chat block: shipped defaults underneath whatever a row stores, one level deep per group. */
export function chatConfig(config: Pick<MetaSocialConfig, "chat">): ChatConfig {
  const c = (config.chat ?? {}) as DeepPartial<ChatConfig>;
  const d = DEFAULT_CHAT_CONFIG;
  return {
    enabled: { ...d.enabled, ...(c.enabled ?? {}) },
    maxLength: { ...d.maxLength, ...(c.maxLength ?? {}) },
    minLevelToPost: c.minLevelToPost ?? d.minLevelToPost,
    burst: { ...d.burst, ...(c.burst ?? {}) },
    sustained: { ...d.sustained, ...(c.sustained ?? {}) },
    floodPerMinute: { ...d.floodPerMinute, ...(c.floodPerMinute ?? {}) },
    linkPolicy: c.linkPolicy ?? d.linkPolicy,
    maxMentionsPerPost: c.maxMentionsPerPost ?? d.maxMentionsPerPost,
    reportAutoHideThreshold: c.reportAutoHideThreshold ?? d.reportAutoHideThreshold,
    retention: {
      corp: { ...d.retention.corp, ...(c.retention?.corp ?? {}) },
      galaxy: { ...d.retention.galaxy, ...(c.retention?.galaxy ?? {}) },
      hails: { ...d.retention.hails, ...(c.retention?.hails ?? {}) },
    },
  };
}

export function validateChatConfig(c: ChatConfig): string[] {
  const errors: string[] = [];
  const posInt = (v: unknown, name: string, min = 1) => {
    if (!Number.isInteger(v) || (v as number) < min) errors.push(`meta_social: chat.${name} must be an integer >= ${min}`);
  };
  for (const k of ["corp", "galaxy", "hails"] as const) {
    if (typeof c.enabled[k] !== "boolean") errors.push(`meta_social: chat.enabled.${k} must be a boolean`);
    posInt(c.maxLength[k], `maxLength.${k}`);
    posInt(c.retention[k].messages, `retention.${k}.messages`, 0);
    posInt(c.retention[k].days, `retention.${k}.days`, 0);
  }
  if (c.maxLength.corp > CORP_MESSAGE_HARD_MAX_LENGTH) {
    errors.push(`meta_social: chat.maxLength.corp must be <= ${CORP_MESSAGE_HARD_MAX_LENGTH} (the corp_messages DB CHECK)`);
  }
  posInt(c.minLevelToPost, "minLevelToPost");
  posInt(c.burst.messages, "burst.messages");
  posInt(c.burst.windowSeconds, "burst.windowSeconds");
  posInt(c.sustained.messages, "sustained.messages");
  posInt(c.sustained.windowSeconds, "sustained.windowSeconds");
  posInt(c.floodPerMinute.corp, "floodPerMinute.corp");
  posInt(c.floodPerMinute.galaxy, "floodPerMinute.galaxy");
  if (c.linkPolicy !== "block" && c.linkPolicy !== "allow") errors.push('meta_social: chat.linkPolicy must be "block" or "allow"');
  posInt(c.maxMentionsPerPost, "maxMentionsPerPost", 0);
  posInt(c.reportAutoHideThreshold, "reportAutoHideThreshold");
  return errors;
}

/**
 * The ONE spam gate (v0.3 §4), pure. `recent` = when this player's messages
 * landed on ANY surface, newest or oldest first, within the sustained
 * window. Refusal carries how long until the next message would pass.
 */
export type ChatRateCheck = { ok: true } | { ok: false; retryAfterSeconds: number };

export function checkChatRate(recent: readonly Date[], config: ChatConfig, now: Date): ChatRateCheck {
  const t = now.getTime();
  let retryAfterMs = 0;
  for (const w of [config.burst, config.sustained]) {
    const windowMs = w.windowSeconds * 1000;
    const inWindow = recent.map((d) => d.getTime()).filter((ms) => ms > t - windowMs).sort((a, b) => a - b);
    if (inWindow.length >= w.messages) {
      // The oldest message in the window is what has to age out first.
      const oldestBlocking = inWindow[inWindow.length - w.messages]!;
      retryAfterMs = Math.max(retryAfterMs, oldestBlocking + windowMs - t);
    }
  }
  return retryAfterMs > 0 ? { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) } : { ok: true };
}

/**
 * Link block (v0.3 Q3): a scheme, a `www.` host, or a bare domain with a
 * well-known TLD. Broad on purpose — a false positive costs a rephrase, a
 * missed phishing link costs a captain — but not every TLD: `.chat`, `.live`
 * and friends collide with ordinary sentences in a chat app.
 */
const LINK_PATTERN =
  /(?:https?:\/\/|ftp:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|gg|tv|me|co|app|dev|xyz|ly|cc)\b(?:\/\S*)?/i;

export function containsLink(text: string): boolean {
  return LINK_PATTERN.test(text);
}

/** v1's list (functions/src/utils/profanityFilter.ts) — config data now. */
export const DEFAULT_PROFANITY_DENYLIST = [
  "fuck",
  "shit",
  "damn",
  "bitch",
  "asshole",
  "cunt",
  "nigger",
  "faggot",
  "whore",
  "slut",
  "dick",
  "cock",
  "pussy",
  "bastard",
];

export interface MetaSocialConfig {
  profanityDenylist: string[];
  /**
   * RETIRED 2026-09-30 (comms-hub v0.3 leg 4): paid player announcements
   * became free Galaxy posts under the `chat` block. A stored row may still
   * carry an `announcements` key; the loader drops it and nothing reads it.
   */
  /**
   * Captain rename guards (gap #35). OPTIONAL and PARTIAL for the same
   * reason as `announcements` — read it through `handleRenameConfig()`.
   */
  rename?: Partial<HandleRenameConfig>;
  /** Chat surfaces (comms-hub v0.3 §4). OPTIONAL and PARTIAL — read through `chatConfig()`. */
  chat?: DeepPartial<ChatConfig>;
}

/**
 * Renaming a captain (gap #35).
 *
 * v1's `playerUpdateProfileV1` carried three guards; the v2 port kept only
 * the charset/length rule, and it renamed the wrong thing besides — it wrote
 * the ACCOUNT display name (`users.display_name`), which no in-game surface
 * ever shows. The visible captain name is `players.handle`.
 *
 * The two restored guards:
 *
 *   1. PROFANITY. The same `meta_social.profanityDenylist` corp chat, sector
 *      names, planet names and announcements already use — ONE list. A handle
 *      is the most-displayed string a player controls (feed, leaderboard,
 *      bounty board, sector occupants), so it is the last place to skip it.
 *
 *   2. A COOLDOWN. v1's reason (#1087 leg 3) was concrete: swapping names
 *      mid-fight to dodge combat-log attribution. That reason is STRONGER in
 *      v2, because ~9 denormalized handle columns and every `outbox_events`
 *      payload freeze the name AT WRITE TIME by design ("history survives
 *      roster churn without a join"). We do not rewrite that history — a
 *      story that said "Smuggler destroyed Ace" keeps saying it, and
 *      `moderation_reports.snapshot` is explicitly frozen evidence. The
 *      cooldown plus a public rename story is what keeps the seam honest.
 *
 * `cooldownHours` deliberately lives HERE rather than in `level_gates`: the
 * gates array of a LIVE galaxy has no row for a gate added by new code and
 * `gateFor` fails OPEN — an ungated rename is precisely the dodge above.
 */
export interface HandleRenameConfig {
  /** Master switch — a season can freeze names entirely. */
  enabled: boolean;
  /** Hours between renames, per account. v1's #1087 leg 3 value was 24. */
  cooldownHours: number;
  /**
   * Post a PUBLIC feed story when a captain renames. On by default: the
   * denormalized name copies are never rewritten, so the galaxy needs one
   * place that connects the old name to the new one.
   */
  announce: boolean;
}

export const DEFAULT_HANDLE_RENAME_CONFIG: HandleRenameConfig = {
  enabled: true,
  cooldownHours: 24,
  announce: true,
};

/**
 * THE read path for the rename block — a stored `meta_social` row written
 * before this feature has no `rename` key at all, so no LIVE galaxy needs a
 * console paste to get the guards.
 */
export function handleRenameConfig(config: Pick<MetaSocialConfig, "rename">): HandleRenameConfig {
  return { ...DEFAULT_HANDLE_RENAME_CONFIG, ...(config.rename ?? {}) };
}

export type RenameBlocker = "DISABLED" | "INVALID" | "PROFANITY" | "UNCHANGED";

export type RenameValidation =
  | { ok: true; handle: string }
  | { ok: false; code: RenameBlocker; reason: string };

/**
 * THE shape/profanity gate for a captain rename. Charset and bounds come
 * from `validateHandle` (the same rule bootstrap and season-join use — one
 * copy); this adds only the enabled switch, the shared denylist, and the
 * no-op check, so a player who retypes their own name never burns a
 * cooldown. Pure: uniqueness and the cooldown clock need I/O and live at the
 * write path.
 */
export type NameValidation = { ok: true; handle: string } | { ok: false; code: "INVALID" | "PROFANITY"; reason: string };

/**
 * THE screen every player-chosen display name passes — first captain name
 * (bootstrap), season handle (joinSeason), corp name (createCorp) and rename.
 * Charset/length via `validateHandle`, then the ONE shared profanity
 * denylist. Beta-exit M11: before this, only renames were screened, so an
 * obscene name walked in at signup and was caught only if it tried to change.
 */
export function validateName(
  raw: string,
  denylist: string[],
  bounds?: Parameters<typeof validateHandle>[1]
): NameValidation {
  const valid = validateHandle(raw, bounds);
  if (!valid.ok) return { ok: false, code: "INVALID", reason: valid.reason };
  if (containsProfanity(valid.handle, denylist)) {
    return { ok: false, code: "PROFANITY", reason: "That name isn't allowed. Please choose another." };
  }
  return { ok: true, handle: valid.handle };
}

export function validateRename(
  raw: string,
  currentHandle: string,
  denylist: string[],
  config: HandleRenameConfig
): RenameValidation {
  if (!config.enabled) {
    return { ok: false, code: "DISABLED", reason: "Captain names are frozen this season" };
  }
  const valid = validateName(raw, denylist);
  if (!valid.ok) return valid;
  // The no-op test uses the DB's uniqueness key, so "bob" -> "Bob  " is the
  // no-op it looks like and never burns a cooldown.
  if (normalizeHandle(valid.handle) === normalizeHandle(currentHandle)) {
    return { ok: false, code: "UNCHANGED", reason: "That is already your name" };
  }
  return { ok: true, handle: valid.handle };
}

/**
 * When the next rename unlocks, or null when it is available now. Pure: the
 * clock is injected, per the domain rule.
 */
export function renameAvailableAt(lastChangedAt: Date | null, config: HandleRenameConfig): Date | null {
  if (!lastChangedAt || config.cooldownHours <= 0) return null;
  const at = new Date(lastChangedAt.getTime() + config.cooldownHours * 3_600_000);
  return at;
}

export const DEFAULT_META_SOCIAL_CONFIG: MetaSocialConfig = {
  profanityDenylist: DEFAULT_PROFANITY_DENYLIST,
  rename: DEFAULT_HANDLE_RENAME_CONFIG,
};

export function validateMetaSocialConfig(config: MetaSocialConfig): string[] {
  const errors: string[] = [];
  if (!Array.isArray(config.profanityDenylist)) errors.push("meta_social: profanityDenylist must be an array");
  errors.push(...validateChatConfig(chatConfig(config)));
  const r = handleRenameConfig(config);
  if (typeof r.enabled !== "boolean") errors.push("meta_social: rename.enabled must be a boolean");
  if (typeof r.announce !== "boolean") errors.push("meta_social: rename.announce must be a boolean");
  if (!Number.isFinite(r.cooldownHours) || r.cooldownHours < 0) {
    errors.push("meta_social: rename.cooldownHours must be a non-negative number");
  }
  return errors;
}


/**
 * Announcement charset. Wider than the sector/planet name gate (which is
 * name-shaped) because this is a SENTENCE — it needs terminal punctuation
 * and quotes — but still an allowlist, not a denylist: no control
 * characters, no newlines, no zero-width or bidi tricks, nothing that could
 * render as markup on a surface every player in the galaxy reads.
 *
 * Latin-1/Extended-A (À-ɏ) plus typographic dashes, curly quotes and the
 * ellipsis are allowed: the security value here is blocking INVISIBLE and
 * DIRECTIONAL characters, not blocking "café" or an em dash. Zero-width
 * (U+200B-200F), bidi overrides (U+202A-202E) and the rest of the
 * general-punctuation block stay out by construction — the ranges above
 * stop at U+2026.
 */
/** Hard ceiling = the `galaxy_messages_body_len` CHECK; `chat.maxLength.galaxy` may only tighten below it. */
export const GALAXY_POST_HARD_MAX_LENGTH = 280;
export const GALAXY_POST_MIN_LENGTH = 1;

const ANNOUNCEMENT_PATTERN =
  /^[a-zA-Z0-9À-ɏ‐-―‘’“”… '\-.,!?:;"()&/+%$#@*_=]+$/;

export type PostBodyValidation =
  | { ok: true; body: string }
  | { ok: false; code: PostBodyBlocker; reason: string };

export type PostBodyBlocker = "BAD_CHARS" | "BAD_LENGTH" | "PROFANITY";

/**
 * THE shape/profanity gate for a player-written SENTENCE on a galaxy-wide
 * surface (Galaxy posts; announcements before them). Same denylist as corp
 * chat and player-bestowed names — ONE list, on the `meta_social` config —
 * only the charset and the bounds differ, because the surface does.
 */
export function validatePostBody(raw: string, denylist: string[], bounds: { minLength: number; maxLength: number }): PostBodyValidation {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && !ANNOUNCEMENT_PATTERN.test(trimmed)) {
    return { ok: false, code: "BAD_CHARS", reason: "Posts may only contain letters, numbers, spaces and ordinary punctuation" };
  }
  const body = trimmed.replace(/ {2,}/g, " ");
  if (body.length < bounds.minLength || body.length > bounds.maxLength) {
    return { ok: false, code: "BAD_LENGTH", reason: `Posts must be ${bounds.minLength}–${bounds.maxLength} characters` };
  }
  if (containsProfanity(body, denylist)) {
    return { ok: false, code: "PROFANITY", reason: "That post is not fit for the galaxy" };
  }
  return { ok: true, body };
}

/** Case-insensitive substring match — a content gate, not moderation. */
export function containsProfanity(text: string, denylist: string[]): boolean {
  const lowered = text.toLowerCase();
  return denylist.some((word) => word.length > 0 && lowered.includes(word.toLowerCase()));
}

// ---------------------------------------------------------------------------
// Mentions (comms-hub v0.3 §1.2) — parsing and resolution are PURE; the repo
// supplies the galaxy's matching handles/corp names and fans out the rows.
// ---------------------------------------------------------------------------

export const MENTION_MAX_WORDS = 3;

/**
 * Every `@` in the body with the phrases it could name, LONGEST first
 * ("a b c", "a b", "a"). A manual scan rather than a global regex: a greedy
 * word run would swallow the space before the NEXT `@` and drop it, and a
 * lookbehind is not something every mobile JS engine has.
 */
export function mentionCandidates(body: string, maxWords = MENTION_MAX_WORDS): Array<{ at: number; phrases: string[] }> {
  const out: Array<{ at: number; phrases: string[] }> = [];
  const isWordChar = (ch: string) => /[A-Za-z0-9]/.test(ch);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "@") continue;
    if (i > 0 && isWordChar(body[i - 1]!)) continue; // an email, not a mention
    if (!isWordChar(body[i + 1] ?? "")) continue; // a bare "@"
    let j = i + 1;
    while (j < body.length && (isWordChar(body[j]!) || body[j] === " ")) j++;
    const words = body.slice(i + 1, j).trim().split(/ +/).filter(Boolean).slice(0, maxWords);
    if (words.length === 0) continue;
    const phrases: string[] = [];
    for (let n = words.length; n >= 1; n--) phrases.push(words.slice(0, n).join(" "));
    out.push({ at: i, phrases });
  }
  return out;
}

export interface MentionTarget {
  kind: "player" | "corp";
  id: string;
  name: string;
}

/**
 * Resolve each `@` to the LONGEST phrase that names a player (first) or a
 * corp in the galaxy, case-insensitively. Unknown mentions stay plain text.
 * Distinct by target; a corp is mentioned once per post however many times
 * it is written. The caller enforces the cap (`maxMentionsPerPost`).
 */
export function resolveMentions(
  body: string,
  known: { players: ReadonlyArray<{ id: string; handle: string }>; corps: ReadonlyArray<{ id: string; name: string }> }
): MentionTarget[] {
  const players = new Map(known.players.map((p) => [normalizeHandle(p.handle), p] as const));
  const corps = new Map(known.corps.map((c) => [normalizeHandle(c.name), c] as const));
  const seen = new Set<string>();
  const out: MentionTarget[] = [];
  for (const { phrases } of mentionCandidates(body)) {
    for (const phrase of phrases) {
      const key = normalizeHandle(phrase);
      const p = players.get(key);
      const c = p ? undefined : corps.get(key);
      const target: MentionTarget | undefined = p ? { kind: "player", id: p.id, name: p.handle } : c ? { kind: "corp", id: c.id, name: c.name } : undefined;
      if (!target) continue;
      const dedupe = `${target.kind}:${target.id}`;
      if (!seen.has(dedupe)) {
        seen.add(dedupe);
        out.push(target);
      }
      break;
    }
  }
  return out;
}
