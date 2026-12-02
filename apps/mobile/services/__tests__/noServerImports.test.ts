/**
 * Guardrail: NO shipped mobile file may take a RUNTIME import from
 * @bbs/contracts.
 *
 * Contracts calls `initTRPC…create()` at module scope, so it is server code.
 * Type-only imports are fine — TypeScript erases them and metro never sees
 * the module. A VALUE import is what crosses the line: it drags
 * @trpc/server into the browser bundle, which throws
 *
 *   Uncaught Error: You're trying to use @trpc/server in a non-server
 *   environment. This is not supported by default.
 *
 * during app bootstrap. That shipped to production in v2.0.14 via
 * `eventDescriptions.ts` importing `feedSeverityFor`; the symbol lives in
 * @bbs/domain (pure by guardrail), and that is where clients must read it.
 * It shipped AGAIN in v2.0.18 via the console's Broadcast.tsx, blanking
 * admin. for four days — so this scan now covers apps/admin too (admin has
 * no test runner of its own; this is the same cross-package pattern as
 * apps/game's xp-telemetry scan). Browser code that needs a contracts
 * VALUE imports the trpc-free "@bbs/contracts/schemas" subpath, which this
 * regex deliberately does not match.
 *
 * Tests are exempt — they run under node, where contracts loads fine.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MOBILE_ROOT = join(__dirname, "..", "..");
const ADMIN_ROOT = join(__dirname, "..", "..", "..", "admin", "src");
const SKIP_DIRS = new Set(["node_modules", "dist", ".expo", "__tests__", "android", "ios"]);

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

/** `import type { X } from "@bbs/contracts"` and inline `type` specifiers are erased. */
function hasRuntimeContractsImport(source: string): boolean {
  const importRe = /import\s+([\s\S]*?)\s+from\s+["']@bbs\/contracts["']/g;
  for (const match of source.matchAll(importRe)) {
    const clause = match[1] ?? "";
    if (clause.trimStart().startsWith("type ")) continue; // import type { … }
    const named = clause.match(/\{([\s\S]*)\}/)?.[1];
    if (named === undefined) return true; // default/namespace import — runtime
    const specifiers = named
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (specifiers.some((s) => !s.startsWith("type "))) return true;
  }
  return false;
}

describe("mobile bundle stays free of server code", () => {
  it("no shipped file takes a runtime import from @bbs/contracts", () => {
    const offenders = sourceFiles(MOBILE_ROOT)
      .filter((file) => hasRuntimeContractsImport(readFileSync(file, "utf8")))
      .map((file) => file.slice(MOBILE_ROOT.length + 1));

    expect(offenders, `Import the value from @bbs/domain instead — @bbs/contracts builds tRPC at module scope`).toEqual([]);
  });

  it("no admin console file takes a runtime import from @bbs/contracts", () => {
    const offenders = sourceFiles(ADMIN_ROOT)
      .filter((file) => hasRuntimeContractsImport(readFileSync(file, "utf8")))
      .map((file) => file.slice(ADMIN_ROOT.length + 1));

    expect(offenders, `Use "@bbs/contracts/schemas" (or @bbs/domain) for values — the contracts barrel builds tRPC at module scope and blanks the console`).toEqual([]);
  });

  it("detects a runtime import (and ignores type-only ones)", () => {
    expect(hasRuntimeContractsImport(`import { feedSeverityFor } from "@bbs/contracts";`)).toBe(true);
    expect(hasRuntimeContractsImport(`import contracts from "@bbs/contracts";`)).toBe(true);
    expect(hasRuntimeContractsImport(`import type { AppRouter } from "@bbs/contracts";`)).toBe(false);
    expect(hasRuntimeContractsImport(`import { type AppRouter } from "@bbs/contracts";`)).toBe(false);
    expect(hasRuntimeContractsImport(`import { type A, feedSeverityFor } from "@bbs/contracts";`)).toBe(true);
  });
});
