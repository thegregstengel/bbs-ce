/**
 * `/bbs-config.js` — the runtime settings of a self-hosted BBS's two browser
 * apps (self-contained BBS plan §5.1). The web client and the console load it
 * with a `<script>` tag BEFORE their bundle:
 *
 *     window.__BBS__ = {"selfHosted":true,"authMode":"local","version":"3.2.0","firebase":null};
 *
 * ONLY ON A SELF-HOSTED SERVER. `registerBbsConfig` adds the route when
 * SELF_HOSTED=1 and does nothing otherwise, so the hosted API has no such
 * path (Fastify's 404) and never grows one.
 *
 * WHAT IT IS MADE OF. The server's own environment, read once at boot:
 *   authMode   the same value the server runs with (auth.ts);
 *   version    BBS_VERSION — set by the image build; null when unset, which
 *              is the honest answer for a server started some other way;
 *   firebase   null with built-in accounts. With bring-your-own Firebase
 *              (plan §4.3), the sysop's Firebase WEB config: API key, auth
 *              domain, project id, sender id, app id, and optionally a
 *              reCAPTCHA site key. These are public values by design — every
 *              Firebase web app ships them to every visitor.
 *
 * It is an unauthenticated endpoint, so: nothing secret goes in; the body is
 * a constant built at boot (no database, no per-request work); it is exempt
 * from the rate limiter (a page that was refused this file would fall back to
 * the hosted game's settings — the wrong API entirely); and it is never
 * cached, so a restart with new settings shows on the next page load.
 *
 * SAFE SERIALISATION. Environment values are written by the sysop, not by us.
 * `JSON.stringify` already yields a valid JavaScript expression in which a
 * string cannot end early; on top of that every `<`, `>`, `&` and the two
 * Unicode line separators are written as `\uXXXX` escapes, so no value can
 * close a script element or start markup even if this text were pasted into
 * an HTML page.
 */
import type { FastifyInstance } from "fastify";
import type { AuthMode } from "@bbs/contracts";
import { resolveSelfHosted } from "@bbs/jobs";
import { resolveAuthMode } from "./auth/verifier.js";

export const BBS_CONFIG_PATH = "/bbs-config.js";

/** The Firebase web config as the client's runtime settings parse it (apps/mobile config/runtimeConfig.ts). */
export interface BbsFirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  messagingSenderId: string;
  appId: string;
  recaptchaSiteKey?: string;
}

export interface BbsRuntimeConfig {
  selfHosted: true;
  authMode: AuthMode;
  version: string | null;
  firebase: BbsFirebaseWebConfig | null;
}

/** Which variable feeds which field of the Firebase web config. All five are required together. */
const FIREBASE_WEB_ENV: ReadonlyArray<[field: keyof BbsFirebaseWebConfig, variable: string]> = [
  ["apiKey", "FIREBASE_WEB_API_KEY"],
  ["authDomain", "FIREBASE_AUTH_DOMAIN"],
  ["projectId", "FIREBASE_PROJECT_ID"],
  ["messagingSenderId", "FIREBASE_SENDER_ID"],
  ["appId", "FIREBASE_APP_ID"],
];

/**
 * The settings object for this server. Throws — stopping the boot — when the
 * server runs bring-your-own Firebase without a complete web config: no
 * browser could sign in, and saying so at start is kinder than a blank page.
 */
export function bbsRuntimeConfig(env: NodeJS.ProcessEnv = process.env): BbsRuntimeConfig {
  const authMode = resolveAuthMode(env);
  const version = env.BBS_VERSION ? env.BBS_VERSION : null;
  if (authMode === "local") return { selfHosted: true, authMode, version, firebase: null };

  const missing = FIREBASE_WEB_ENV.filter(([, variable]) => !env[variable]).map(([, variable]) => variable);
  if (missing.length > 0) {
    throw new Error(
      `SELF_HOSTED=1 with AUTH_MODE=firebase needs the Firebase web config for the browser apps; missing: ${missing.join(", ")}. ` +
        "Copy them from the Firebase console (Project settings → Your apps → Web app), or set AUTH_MODE=local to use built-in accounts instead."
    );
  }
  const firebase = Object.fromEntries(FIREBASE_WEB_ENV.map(([field, variable]) => [field, env[variable]])) as unknown as BbsFirebaseWebConfig;
  if (env.FIREBASE_RECAPTCHA_SITE_KEY) firebase.recaptchaSiteKey = env.FIREBASE_RECAPTCHA_SITE_KEY;
  return { selfHosted: true, authMode, version, firebase };
}

const UNSAFE_IN_SCRIPT = /[<>&\u2028\u2029]/g;

/** `JSON.stringify`, with the characters that mean something to an HTML or JS parser escaped. */
export function serializeForScript(value: unknown): string {
  return JSON.stringify(value).replace(UNSAFE_IN_SCRIPT, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The whole response body. */
export function bbsConfigScript(config: BbsRuntimeConfig): string {
  return `window.__BBS__ = ${serializeForScript(config)};\n`;
}

/**
 * Serve `/bbs-config.js` — on a self-hosted server only. Call it anywhere
 * before `listen`; the route opts out of the rate limiter by itself.
 */
export function registerBbsConfig(app: FastifyInstance, env: NodeJS.ProcessEnv = process.env): void {
  if (!resolveSelfHosted(env)) return;
  const body = bbsConfigScript(bbsRuntimeConfig(env));
  // `rateLimit: false` is @fastify/rate-limit's per-route switch. logLevel
  // warn: every page load fetches this, and it never tells us anything.
  app.get(BBS_CONFIG_PATH, { config: { rateLimit: false }, logLevel: "warn" }, async (_req, reply) =>
    reply
      .header("content-type", "text/javascript; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .send(body)
  );
}
