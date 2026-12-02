#!/usr/bin/env node
/**
 * Add the runtime-settings script tag to an exported web client.
 *
 *   node scripts/inject-runtime-config.mjs [path/to/index.html]     (default: dist/index.html)
 *
 * FOR THE SELF-HOSTED IMAGE BUILD ONLY (self-contained container plan §5.1).
 * It puts
 *
 *   <script src="/bbs-config.js"></script>
 *
 * first in <head>, so the server's settings (`window.__BBS__`) are in place
 * before the app's bundle — a deferred script — runs.
 *
 * The hosted build must NOT run this: Firebase Hosting has no /bbs-config.js,
 * and its catch-all rewrite would answer the request with index.html. Nothing
 * in `package.json`, CI or deploy.yml calls it, and a test keeps it that way
 * (scripts/__tests__/runtimeConfigTag.test.ts).
 *
 * Running it twice changes nothing the second time. It refuses to write a
 * file it does not recognise as the export's index.html.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_CONFIG_SRC = "/bbs-config.js";
export const RUNTIME_CONFIG_TAG = `<script src="${RUNTIME_CONFIG_SRC}"></script>`;

/** How many script tags in `html` load the runtime settings file. */
export function countRuntimeConfigTags(html) {
  return (html.match(/<script\b[^>]*\bsrc=["']\/bbs-config\.js["'][^>]*>/gi) ?? []).length;
}

/**
 * Return `html` with the tag as the first child of <head>.
 * @returns {{ html: string, changed: boolean }}
 */
export function injectRuntimeConfigTag(html) {
  const existing = countRuntimeConfigTags(html);
  if (existing === 1) return { html, changed: false };
  if (existing > 1) throw new Error(`index.html already has ${existing} ${RUNTIME_CONFIG_SRC} script tags`);

  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) throw new Error("index.html has no <head> element");

  const bundle = /<script\b[^>]*\bsrc=["'][^"']*\/_expo\/static\/js\/web\/[^"']+\.js["'][^>]*>/i.exec(html);
  if (!bundle) throw new Error("index.html has no Expo web bundle script — is this an `expo export --platform web` output?");
  if (bundle.index < head.index) throw new Error("the bundle script comes before <head>; refusing to guess where the tag goes");

  const at = head.index + head[0].length;
  const indent = /\n([ \t]*)<head\b/i.exec(html)?.[1] ?? "";
  const out = `${html.slice(0, at)}\n${indent}  ${RUNTIME_CONFIG_TAG}${html.slice(at)}`;
  return { html: out, changed: true };
}

function main(argv) {
  const target = resolve(argv[2] ?? "dist/index.html");
  const { html, changed } = injectRuntimeConfigTag(readFileSync(target, "utf8"));
  if (changed) {
    writeFileSync(target, html);
    console.log(`inject-runtime-config: added ${RUNTIME_CONFIG_TAG} to ${target}`);
  } else {
    console.log(`inject-runtime-config: ${target} already has the tag; nothing to do`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv);
  } catch (error) {
    console.error(`inject-runtime-config: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
