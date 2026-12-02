/**
 * Client identity (#497) — which BUILD sent a request.
 *
 * Official clients from 2.11 on declare themselves with one header,
 * `x-bbs-client: <platform>/<version>/<buildSha>` (e.g. `android/2.11.0/3e15443`),
 * on HTTP; the WebSocket carries the same string as `connectionParams.client`
 * (browsers can't set WS headers). The server resolves every authenticated
 * request to ONE short label and writes it on `game_log.client`, so "which
 * build did this?" and "my automation broke when the update shipped" become
 * SQL instead of a 15-minute request-log join.
 *
 * ONE copy of the grammar, here in domain because both ends need it: the
 * mobile/web client formats the header with `formatClientHeader`, the game
 * server parses it with `resolveClientLabel`. (Not @bbs/contracts — that
 * barrel builds tRPC at module scope and must never enter the bundle.)
 *
 * Labels (all ≤ CLIENT_LABEL_MAX_CHARS, charset [A-Za-z0-9._/:~+-]):
 *   android/2.11.0/3e15443            declared, well-formed
 *   web/2.11.0/3e15443~ua:other       declared, but the User-Agent family
 *                                     disagrees with the platform (a copied
 *                                     header on curl/Node is the classic case)
 *   undeclared:android-okhttp         no header — every Play build 2.6.0–2.10.1
 *   undeclared:browser                no header — a pre-2.11 web bundle (or a
 *                                     script running in a browser tab)
 *   undeclared:other                  no header, non-app/non-browser UA
 *   malformed:<sanitized prefix>      header present but not the grammar
 *
 * NEVER A GATE. The header is client-controlled and trivially spoofable; it
 * is attribution, not authentication. Absence and garbage are both served —
 * an old Play build must never fail a call over it — and both are recorded,
 * because a missing/stale/garbage value on an authenticated mutation is
 * exactly the signal the client-attribution runbook looks for.
 *
 * PURE: no I/O, no clock. The UA → family collapse is passed in by the caller
 * (apps/game appcheck.ts `clientFamily`), so the privacy rule there holds —
 * a raw user-agent is never stored.
 */

/** THE header name. Lowercase — Node lowercases incoming header keys. */
export const CLIENT_HEADER = "x-bbs-client";

/** The WS `connectionParams` key carrying the same string. */
export const CLIENT_CONNECTION_PARAM = "client";

/** Hard cap on any stored label — the value is client-controlled. */
export const CLIENT_LABEL_MAX_CHARS = 96;

/** Raw header values longer than this are malformed without further parsing. */
export const CLIENT_HEADER_MAX_CHARS = 128;

/** How much of a malformed value survives (sanitized) into the label. */
const MALFORMED_PREFIX_CHARS = 48;

export const CLIENT_PLATFORMS = ["android", "ios", "web"] as const;
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];

/** Same three buckets as apps/game appcheck.ts `ClientFamily` (that file owns the UA collapse). */
export type ClientUaFamily = "android-okhttp" | "browser" | "other";

/** What each platform's networking stack looks like by UA family. */
const EXPECTED_FAMILY: Record<ClientPlatform, ClientUaFamily> = {
  // React Native fetch + WebSocket on Android are okhttp.
  android: "android-okhttp",
  // iOS RN fetch is CFNetwork — no "okhttp", no "Mozilla".
  ios: "other",
  // The Expo web export runs in a browser.
  web: "browser",
};

const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,4}$/;
const SHA_RE = /^(?:[0-9a-f]{7,12}|dev)$/;
const PLATFORM_SET: ReadonlySet<string> = new Set(CLIENT_PLATFORMS);

export interface ClientDeclaration {
  platform: ClientPlatform;
  version: string;
  buildSha: string;
}

/** Normalize a build sha to the wire form: 7 lowercase hex chars, else "dev". */
export function normalizeBuildSha(raw: string | null | undefined): string {
  const s = (raw ?? "").trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(s) ? s.slice(0, 7) : "dev";
}

/**
 * Client side: build the header value. Inputs come from the runtime
 * (`Platform.OS`, `Constants.expoConfig.version`, the inlined build sha) and
 * are coerced into the grammar, so the official client always sends a
 * well-formed value even from an odd dev build.
 */
export function formatClientHeader(input: { platform: string; version: string | null | undefined; buildSha: string | null | undefined }): string {
  const platform: ClientPlatform = PLATFORM_SET.has(input.platform) ? (input.platform as ClientPlatform) : "web";
  const version = VERSION_RE.test(input.version ?? "") ? (input.version as string) : "0.0.0";
  return `${platform}/${version}/${normalizeBuildSha(input.buildSha)}`;
}

/** Parse a header value; null when it isn't exactly the grammar. */
export function parseClientHeader(raw: string | null | undefined): ClientDeclaration | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > CLIENT_HEADER_MAX_CHARS) return null;
  const parts = raw.trim().split("/");
  if (parts.length !== 3) return null;
  const [platform, version, buildSha] = parts as [string, string, string];
  if (!PLATFORM_SET.has(platform) || !VERSION_RE.test(version) || !SHA_RE.test(buildSha)) return null;
  return { platform: platform as ClientPlatform, version, buildSha };
}

/** Strip a client-controlled string down to a safe, short label fragment. */
export function sanitizeClientFragment(raw: string, maxChars: number = MALFORMED_PREFIX_CHARS): string {
  return raw.slice(0, maxChars).replace(/[^A-Za-z0-9._/:+-]/g, "_");
}

export interface ResolvedClient {
  /** The value stored on game_log.client. Always set, always ≤ CLIENT_LABEL_MAX_CHARS. */
  label: string;
  /** The declared version — for the appcheck.observe line (never the sha). Null unless well-formed. */
  version: string | null;
  /** True when the header was present and well-formed. */
  declared: boolean;
}

/**
 * Server side: resolve one request to its label. `rawHeader` is the
 * `x-bbs-client` header (or the WS connectionParam); `uaFamily` is the
 * already-collapsed User-Agent family. Never throws.
 */
export function resolveClientLabel(rawHeader: string | string[] | null | undefined, uaFamily: ClientUaFamily): ResolvedClient {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (raw === undefined || raw === null || raw.trim().length === 0) {
    return { label: `undeclared:${uaFamily}`, version: null, declared: false };
  }
  const parsed = parseClientHeader(raw);
  if (!parsed) {
    return { label: `malformed:${sanitizeClientFragment(raw.trim())}`.slice(0, CLIENT_LABEL_MAX_CHARS), version: null, declared: false };
  }
  const base = `${parsed.platform}/${parsed.version}/${parsed.buildSha}`;
  const mismatch = EXPECTED_FAMILY[parsed.platform] !== uaFamily ? `~ua:${uaFamily}` : "";
  return { label: `${base}${mismatch}`.slice(0, CLIENT_LABEL_MAX_CHARS), version: parsed.version, declared: true };
}
