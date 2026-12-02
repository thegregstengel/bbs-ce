/**
 * CSP violation sink for play. (#499) — POST /csp-report.
 *
 * play. ships `Content-Security-Policy-Report-Only` from Firebase Hosting
 * (apps/mobile/firebase.json) with `report-uri /csp-report`. On Cloud Run,
 * Hosting rewrites that same-origin path to THIS service in the same project,
 * so each env's reports land in its own game logs with no per-env URL baked
 * into the policy. An environment on the box (deploy/box) has no Cloud Run
 * `game` service to rewrite to, so its deploy stamps the API host into the
 * policy instead (deploy/box/hosting-config.mjs) and the browser posts here
 * directly — `report-uri` reports are sent without a CORS preflight.
 *
 * What it does: parse both report shapes browsers send, keep only the fields
 * that say WHAT was blocked and WHERE, and write one `csp.report` log line per
 * violation. Nothing is stored. The soak query and the flip-to-enforce steps
 * live in docs/runbooks/play-csp-2026-10-09.md.
 *
 * Guard rails: the body is capped (CSP_REPORT_BODY_LIMIT), at most
 * CSP_REPORT_MAX_ENTRIES violations are logged per request, every string is
 * truncated, URL query strings and fragments are dropped (a blocked URL can
 * carry tokens), `script-sample` is never logged, and the route rides its own
 * `report` rate-limit bucket (ratelimit.ts) so a noisy page cannot flood the
 * log or eat /ready's budget. Always answers 204 — the browser ignores the
 * response, and a scanner learns nothing from it.
 */
import type { FastifyInstance } from "fastify";
import { CSP_REPORT_PATH } from "./ratelimit.js";

/** Bytes. A real report is ~1 KB (the policy text dominates); a Reporting API batch is a few. */
export const CSP_REPORT_BODY_LIMIT = 16 * 1024;
/** Violations logged per request — a Reporting API batch can carry many. */
export const CSP_REPORT_MAX_ENTRIES = 10;
/** Per-field truncation. */
const MAX_FIELD = 256;

/** One normalized violation — the exact shape of the `csp` field on a `csp.report` line. */
export interface CspViolation {
  directive: string | null;
  blockedUri: string | null;
  documentUri: string | null;
  sourceFile: string | null;
  line: number | null;
  column: number | null;
  disposition: string | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v.slice(0, MAX_FIELD) : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
}

/**
 * A URL with its query string and fragment removed. Keywords browsers put in
 * `blocked-uri` ("inline", "eval", "data", "blob", "self") pass through.
 */
export function scrubUrl(v: unknown): string | null {
  return str(typeof v === "string" ? v.split(/[?#]/, 1)[0] : null);
}

/**
 * Normalize either report shape into violations:
 *   - legacy `report-uri` — `{"csp-report": {"blocked-uri": …, …}}`
 *     (Content-Type application/csp-report)
 *   - Reporting API — `[{type: "csp-violation", body: {blockedURL: …}}]`
 *     (Content-Type application/reports+json)
 * Anything else yields an empty list.
 */
export function normalizeCspReport(body: unknown): CspViolation[] {
  const out: CspViolation[] = [];
  if (Array.isArray(body)) {
    for (const r of body) {
      if (out.length >= CSP_REPORT_MAX_ENTRIES) break;
      if (!r || typeof r !== "object") continue;
      const rec = r as Record<string, unknown>;
      if (rec.type !== "csp-violation" || !rec.body || typeof rec.body !== "object") continue;
      const b = rec.body as Record<string, unknown>;
      out.push({
        directive: str(b.effectiveDirective) ?? str(b.violatedDirective),
        blockedUri: scrubUrl(b.blockedURL),
        documentUri: scrubUrl(b.documentURL ?? rec.url),
        sourceFile: scrubUrl(b.sourceFile),
        line: num(b.lineNumber),
        column: num(b.columnNumber),
        disposition: str(b.disposition),
      });
    }
    return out;
  }
  if (body && typeof body === "object" && "csp-report" in body) {
    const b = (body as Record<string, unknown>)["csp-report"];
    if (!b || typeof b !== "object") return out;
    const r = b as Record<string, unknown>;
    out.push({
      directive: str(r["effective-directive"]) ?? str(r["violated-directive"]),
      blockedUri: scrubUrl(r["blocked-uri"]),
      documentUri: scrubUrl(r["document-uri"]),
      sourceFile: scrubUrl(r["source-file"]),
      line: num(r["line-number"]),
      column: num(r["column-number"]),
      disposition: str(r.disposition),
    });
  }
  return out;
}

/** Mount POST /csp-report in its own encapsulated scope (the parsers stay local to it). */
export async function registerCspReport(app: FastifyInstance): Promise<void> {
  await app.register(async (scope) => {
    scope.addContentTypeParser(
      ["application/csp-report", "application/reports+json"],
      { parseAs: "string", bodyLimit: CSP_REPORT_BODY_LIMIT },
      (_req, raw, done) => {
        try {
          done(null, JSON.parse(raw as string));
        } catch {
          // Malformed JSON is noise, not an error worth a 400 + error log.
          done(null, null);
        }
      },
    );
    scope.post(CSP_REPORT_PATH, { bodyLimit: CSP_REPORT_BODY_LIMIT }, async (req, reply) => {
      for (const csp of normalizeCspReport(req.body)) req.log.warn({ csp }, "csp.report");
      return reply.code(204).send();
    });
  });
}
