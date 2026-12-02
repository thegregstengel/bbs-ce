/**
 * What this BBS says about itself: its name, how to reach the sysop, the
 * message of the day and who may sign up.
 *
 * THE one place the client reads it. On a self-hosted BBS the sysop sets
 * these in the setup wizard (plan §6.1) and the server publishes them through
 * the public `site.info` query. It is asked once per page, on first use;
 * until it answers — and if it cannot be asked — every value is unknown and
 * every caller shows its neutral wording ("this BBS", "contact your sysop").
 * Callers already handle a value and already handle null.
 *
 * The hosted game never asks: it is not self-hosted (`isSelfHosted()` is
 * false), nothing here makes a request, and its screens keep their own fixed
 * wording.
 *
 * No React here: `getSiteInfo()` is the current value, `subscribeSiteInfo`
 * tells a listener when it changes, and `src/hooks/useSiteInfo.ts` joins the
 * two for components.
 */
import { isSelfHosted } from "../config/runtimeConfig";
import { publicQuery, type PublicFetch } from "./selfHostApi";

/** Who may create an account: anyone, only with the sysop's invite code, or nobody. */
export type SignUpPolicy = "open" | "code" | "closed";

export interface SiteInfo {
  /** The BBS's own name, or null when it has not said. */
  name: string | null;
  /** How to reach the sysop (free text: an address, a handle), or null. */
  sysopContact: string | null;
  /** The sysop's message of the day, or null. */
  motd: string | null;
  /** The sign-up policy, or null when the server has not been asked or did not say. */
  signUp: SignUpPolicy | null;
}

const UNKNOWN: SiteInfo = Object.freeze({ name: null, sysopContact: null, motd: null, signUp: null });

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Read a `site.info` answer defensively: it comes from a server a sysop
 * runs, and a wrong type in one field must not break the sign-in page.
 * Anything unusable is simply unknown. Pure.
 */
export function parseSiteInfo(data: unknown): SiteInfo {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return UNKNOWN;
  const source = data as Record<string, unknown>;
  const signUp = source.signUp === "open" || source.signUp === "code" || source.signUp === "closed" ? source.signUp : null;
  return { name: text(source.name), sysopContact: text(source.sysopContact), motd: text(source.motd), signUp };
}

let current: SiteInfo = UNKNOWN;
let asked = false;
const listeners = new Set<() => void>();

/**
 * Ask the server, once per page. A no-op on the hosted game and on every call
 * after the first; a failed ask leaves everything unknown (and may be retried
 * by the next page load — a name is not worth a retry loop).
 */
export function loadSiteInfo(fetchImpl?: PublicFetch): void {
  if (asked || !isSelfHosted()) return;
  asked = true;
  void publicQuery("site.info", fetchImpl)
    .then((data) => {
      current = parseSiteInfo(data);
      for (const listener of listeners) listener();
    })
    .catch(() => {
      // Unknown stays unknown; callers show their neutral wording.
    });
}

/**
 * Ask again — for the one moment the answer is known to have changed under
 * an open page: the BBS has just been set up (it was unnamed a minute ago).
 */
export function reloadSiteInfo(fetchImpl?: PublicFetch): void {
  asked = false;
  loadSiteInfo(fetchImpl);
}

/** The value as it stands now. Starts the one request if nobody has yet. */
export function getSiteInfo(): SiteInfo {
  loadSiteInfo();
  return current;
}

/** Be told when the value changes. Returns the function that stops it. */
export function subscribeSiteInfo(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam: forget the answer and that it was asked for. */
export function resetSiteInfoForTests(): void {
  current = UNKNOWN;
  asked = false;
  listeners.clear();
}
