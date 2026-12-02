/**
 * Two guardrails on player-facing copy, both source scans (no renderer, no
 * mocks — these read the shipped .ts/.tsx files with comments stripped, so a
 * comment may still discuss the history a rule exists for).
 *
 * 1. NO pre-release self-label or internal codename ships to a player. The
 *    first screen said "Alpha v2.0.18 • Mobile Edition" for the whole of
 *    launch; every season card and the join confirm dialog said
 *    "Next-generation galaxy"; the join screen rendered a badge reading the
 *    raw platform name. You cannot exit a beta the product keeps announcing.
 *
 * 2. The Trade Wars attribution is present, VERBATIM. John Pritchett — the
 *    Trade Wars 2002 developer and the Trade Wars trademark holder — asked
 *    for a notice stating the copyright and the trademark are his, because he
 *    compiles details on TW-inspired games and cannot have those rights read
 *    as lapsed. The same text ships on the marketing site. This test exists so
 *    a future copy edit cannot quietly water it down.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const MOBILE_ROOT = join(__dirname, "..", "..");
const SKIP_DIRS = new Set(["node_modules", "dist", ".expo", "__tests__", "android", "ios", "assets"]);

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(entry)) sourceFiles(full, acc);
    } else if (/\.tsx?$/.test(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

/** Crude but sufficient: drop /* *\/ and // comments so history can be written down. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

const BANNED: Array<{ label: string; re: RegExp }> = [
  { label: 'pre-release self-label ("Alpha v…")', re: /\bAlpha\s+v/i },
  { label: '"Mobile Edition" (the app is web AND Android from one bundle)', re: /Mobile Edition/i },
  { label: 'internal codename ("next-gen"/"next-generation")', re: /next[-\s]?gen(eration)?\b/i },
  { label: "stale copyright year", re: /©\s*2025\b/ },
];

describe("player-facing copy carries no pre-release self-labels", () => {
  const files = sourceFiles(MOBILE_ROOT);

  it("scans a non-trivial number of shipped files", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  for (const { label, re } of BANNED) {
    it(`no shipped source contains ${label}`, () => {
      const offenders = files
        .filter((f) => re.test(stripComments(readFileSync(f, "utf8"))))
        .map((f) => relative(MOBILE_ROOT, f));
      expect(offenders).toEqual([]);
    });
  }
});

describe("Trade Wars attribution", () => {
  const credits = readFileSync(join(MOBILE_ROOT, "src", "components", "help", "CreditsModal.tsx"), "utf8");
  // The constant is written as concatenated lines; compare on collapsed whitespace.
  const flat = credits.replace(/'\s*\+\s*\n\s*'/g, "").replace(/\s+/g, " ");

  const REQUIRED = [
    "Big Bang Smugglers is an independent game, inspired by the classic BBS door game Trade Wars.",
    "Trade Wars 2002 is copyright © John Pritchett.",
    "Trade Wars™ is a trademark of John Pritchett.",
    "Big Bang Smugglers is not affiliated with or endorsed by John Pritchett.",
  ];

  for (const sentence of REQUIRED) {
    it(`states: ${sentence}`, () => {
      expect(flat).toContain(sentence);
    });
  }

  it("thanks the early bug hunters by handle", () => {
    expect(flat).toContain("The Plague");
    expect(flat).toContain("Lucifer");
  });
});
