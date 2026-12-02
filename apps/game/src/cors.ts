/**
 * CORS — which web origins a BROWSER lets call this API. Auth still rules;
 * CORS only decides which pages may ask at all.
 *
 * TWO RULES, AND EXACTLY ONE APPLIES:
 *
 *   the hosted game (SELF_HOSTED unset) — `hostedCorsOrigins`. The list and
 *     the test that built it are what sat inline in index.ts, moved here
 *     unchanged: the console, the hosted game clients, and — outside prod
 *     only — localhost dev origins.
 *
 *   a self-hosted BBS (SELF_HOSTED=1) — `selfHostedCorsOrigins`. NONE of the
 *     above. The bundled web client and console are served from the API's own
 *     origin, which needs no CORS at all, so the default is "no other origin".
 *     A sysop who hosts a web client elsewhere lists it in `CORS_ORIGINS`.
 *
 * The self-hosted rule REPLACES the hosted one rather than adding to it: the
 * hosted list keys "may localhost call?" on FIREBASE_PROJECT_ID, which is
 * unset with built-in accounts — so on a sysop's server it would let any page
 * served on a player's own machine script the API, and the official origins
 * have no business there either.
 *
 * `credentials` is false in both. The refresh cookie is `SameSite=Strict`, so
 * the browser never attaches it to a request from another site, and with
 * credentials off a cross-origin page could not read an answer that depended
 * on it anyway. That is what makes `CORS_ORIGINS=*` safe to offer: a page on
 * another origin can call the API only with a token it already holds.
 */
import { resolveSelfHosted } from "@bbs/jobs";
import { hostedCorsOrigins, type CorsOrigin } from "./hosted/cors.js";

export { hostedCorsOrigins };

type Origin = CorsOrigin;

/** What `@fastify/cors` is registered with. */
export interface CorsSettings {
  /** An allow-list, or "*" for every origin (self-hosted `CORS_ORIGINS=*` only). */
  origin: Origin[] | "*";
  credentials: false;
}

/**
 * Is this one entry of `CORS_ORIGINS` an origin as a browser sends it —
 * `scheme://host[:port]`, http or https, and nothing after it? Anything else
 * (a path, a trailing slash, a bare host name) could never match an `Origin`
 * header, so it is reported instead of silently doing nothing. That includes
 * `https://*.example`: there are no wildcard hosts here — it is every origin
 * (`*` alone) or the ones listed.
 */
function isOrigin(entry: string): boolean {
  if (entry.includes("*")) return false;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && url.origin === entry;
}

/**
 * A self-hosted BBS's origins: `CORS_ORIGINS`, a comma-separated list, and
 * nothing else. Empty or unset = no other origin may call. `*` anywhere in
 * the list = every origin.
 *
 * An entry that is not an origin is skipped with a warning — the server still
 * starts, and with one origin fewer than the sysop meant, never one more.
 */
export function selfHostedCorsOrigins(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => {}
): Origin[] | "*" {
  const entries = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.includes("*")) return "*";
  const origins: string[] = [];
  for (const entry of entries) {
    if (isOrigin(entry)) origins.push(entry);
    else warn(`CORS_ORIGINS: ignoring ${JSON.stringify(entry)} — an origin looks like https://client.example (scheme, host, optional port, no path)`);
  }
  return origins;
}

/** The CORS settings for this process: one rule or the other, never both. */
export function corsSettings(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = () => {}): CorsSettings {
  return {
    origin: resolveSelfHosted(env) ? selfHostedCorsOrigins(env, warn) : hostedCorsOrigins(env),
    credentials: false,
  };
}
