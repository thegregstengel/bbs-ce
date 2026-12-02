/**
 * THE HOSTED GAME IS UNTOUCHED. With SELF_HOSTED and AUTH_MODE both unset —
 * staging and prod — none of the self-hosted code can be reached, and the
 * modules that act at boot are not even loaded.
 *
 * Proven three ways (the pattern of auth-mode.test.ts):
 *
 *  1. Behaviour, with a database that fails the test if it is touched: the
 *     new public procedures refuse or answer a constant BEFORE any read, and
 *     nothing is hashed.
 *  2. Load markers: `vi.mock` factories for selfhost/boot.js and
 *     selfhost/unattended.js run only when something imports those modules.
 *     After loading the whole router and making the calls above the count is
 *     still 0; the last test is the control that shows the marker does fire.
 *  3. A source walk, which sees the paths no test exercises:
 *       - the SELF_HOSTED variable is read in exactly one file;
 *       - selfhost/boot.ts is imported only by index.ts, only with a dynamic
 *         `import()`, on a line that is conditional on the flag;
 *       - selfhost/unattended.ts is imported only by selfhost/boot.ts;
 *       - the CLI is imported by nothing in the server;
 *       - index.ts's new statements are each behind the flag or a function
 *         that returns at once without it.
 *
 * (Other files hold the rest of "nothing changed": the CORS list and the
 * limiter's boot line in selfhost-http.test.ts, the stats sink choice in
 * public-stats-file-sink.integration.test.ts, the sweep in
 * selfhost-unattended.integration.test.ts and seasonops.integration.test.ts.)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCallerFactory, type RequestContext } from "@bbs/contracts";
import { OFFICIAL_SITE_INFO } from "@bbs/domain";

const marker = vi.hoisted(() => ({ loads: [] as string[] }));
vi.mock("../selfhost/boot.js", () => {
  marker.loads.push("selfhost/boot.js");
  return { prepareSelfHostedServer: async () => {}, finishSelfHostedBoot: async () => {} };
});
vi.mock("../selfhost/unattended.js", () => {
  marker.loads.push("selfhost/unattended.js");
  return {};
});

// Pass-through spy, so "no hash was spent" is a count.
const scrypt = vi.hoisted(() => ({ hashPassword: vi.fn() }));
vi.mock("../auth/password.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../auth/password.js")>();
  scrypt.hashPassword.mockImplementation(real.hashPassword);
  return { ...real, hashPassword: scrypt.hashPassword };
});

import { appRouter } from "../router.js";

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
});

/** A database that fails the test if anything so much as looks at it. */
const untouchableDb = new Proxy({}, { get: (_t, prop) => { throw new Error(`the database was touched (${String(prop)})`); } }) as RequestContext["db"];
const createCaller = createCallerFactory(appRouter);
/** The hosted game: Firebase mode (no `localAuth` on the context), a caller with or without a uid. */
function hostedCaller(uid: string | null) {
  return createCaller({
    db: untouchableDb,
    auth: { uid, appCheckVerified: true, emailVerified: !!uid, signInProvider: uid ? "google.com" : null, email: uid ? "p@example.test" : null },
  });
}

describe("SELF_HOSTED and AUTH_MODE unset — the hosted game", () => {
  afterEach(() => {
    expect(marker.loads).toEqual([]);
  });

  it.each([{}, { SELF_HOSTED: "" }, { SELF_HOSTED: "0" }])("%j: setup.* does not exist — NOT_FOUND before input parsing, before any read, before any hash", async (env) => {
    delete process.env.SELF_HOSTED;
    delete process.env.AUTH_MODE;
    Object.assign(process.env, env);
    scrypt.hashPassword.mockClear();
    for (const caller of [hostedCaller(null), hostedCaller("fb-uid")]) {
      await expect(caller.setup.status()).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller.setup.claim({ code: "K7QF-2MXD-9HTR-4WPA", loginName: "sysop", password: "a long enough password", captainName: "Sysop" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // An input that would not even parse gets the same answer: the gate is first.
      await expect(caller.setup.claim({} as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(scrypt.hashPassword).not.toHaveBeenCalled();
  });

  it("site.info answers the official constant and reads nothing", async () => {
    delete process.env.SELF_HOSTED;
    await expect(hostedCaller(null).site.info()).resolves.toEqual({ name: "Big Bang Smugglers", sysopContact: null, motd: null, signUp: "open" });
    await expect(hostedCaller("fb-uid").site.info()).resolves.toEqual(OFFICIAL_SITE_INFO);
  });

  it("auth.methods and the refused auth.* calls are what they were, and read nothing", async () => {
    delete process.env.SELF_HOSTED;
    await expect(hostedCaller(null).auth.methods()).resolves.toEqual({ mode: "firebase", local: null });
    await expect(hostedCaller(null).auth.signUp({ loginName: "someone", password: "a long enough password", inviteCode: "anything" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });
});

describe("source walk — where the flag is read and who loads the boot code", () => {
  const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const REPO = resolve(SRC, "..", "..", "..");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return ["__tests__", "node_modules", "dist"].includes(entry.name) ? [] : sourceFiles(path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
  }

  /** Every module specifier a file imports, and whether that import is a dynamic `import()`. */
  function importsOf(file: string): Array<{ specifier: string; dynamic: boolean }> {
    const text = readFileSync(file, "utf8");
    const found: Array<{ specifier: string; dynamic: boolean }> = [];
    for (const m of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) found.push({ specifier: m[1]!, dynamic: true });
    for (const m of text.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/g)) found.push({ specifier: m[1]!, dynamic: false });
    for (const m of text.matchAll(/\bimport\s*["']([^"']+)["']/g)) found.push({ specifier: m[1]!, dynamic: false });
    return found;
  }

  const gameFiles = sourceFiles(SRC);
  const rel = (file: string) => relative(SRC, file);
  const pointsAt = (file: string, specifier: string, target: string) =>
    specifier.startsWith(".") && rel(resolve(dirname(file), specifier)).replace(/\.js$/, ".ts") === target;
  const importersOf = (target: string) =>
    gameFiles.flatMap((f) => importsOf(f).filter((i) => pointsAt(f, i.specifier, target)).map((i) => ({ file: rel(f), dynamic: i.dynamic })));

  it("the SELF_HOSTED variable is read in one file in the whole server", () => {
    const serverFiles = [
      ...gameFiles,
      ...sourceFiles(join(REPO, "apps", "worker", "src")),
      ...readdirSync(join(REPO, "packages"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => sourceFiles(join(REPO, "packages", entry.name, "src"))),
    ];
    expect(serverFiles.length).toBeGreaterThan(150);
    // `env.SELF_HOSTED`, `process.env.SELF_HOSTED`, `env["SELF_HOSTED"]` — a read, not a mention in a comment.
    const reads = /\.SELF_HOSTED\b|\[\s*["'`]SELF_HOSTED["'`]\s*\]/;
    const readers = serverFiles.filter((file) => reads.test(readFileSync(file, "utf8"))).map((file) => relative(REPO, file));
    expect(readers).toEqual([join("packages", "jobs", "src", "selfHosted.ts")]);
  });

  it("selfhost/boot.ts is loaded by index.ts alone, with import(), only when the flag is set", () => {
    expect(importersOf(join("selfhost", "boot.ts"))).toEqual([{ file: "index.ts", dynamic: true }]);
    const index = readFileSync(join(SRC, "index.ts"), "utf8");
    // The constant comes from the one reader of the flag…
    expect(index).toContain("const selfHosted = isSelfHosted();");
    // …and the import is the false branch's `null` without it.
    expect(index).toContain('const selfHostBoot = selfHosted ? await import("./selfhost/boot.js") : null;');
    // Both calls into it go through that possibly-null value.
    expect(index.match(/selfHostBoot\b/g)).toHaveLength(3);
    expect(index).toContain("await selfHostBoot?.prepareSelfHostedServer(");
    expect(index).toContain("void selfHostBoot?.finishSelfHostedBoot(");
  });

  it("selfhost/unattended.ts is loaded by selfhost/boot.ts alone", () => {
    expect(importersOf(join("selfhost", "unattended.ts"))).toEqual([{ file: join("selfhost", "boot.ts"), dynamic: false }]);
  });

  it("the `bbs` command is its own program: nothing in the server imports it", () => {
    expect(importersOf("cli.ts")).toEqual([]);
    expect(importersOf(join("cli", "commands.ts"))).toEqual([{ file: "cli.ts", dynamic: false }]);
    // And it loads none of the server's start-up: no auth selector, no router.
    const cliImports = [join(SRC, "cli.ts"), join(SRC, "cli", "commands.ts")].flatMap((f) => importsOf(f).map((i) => i.specifier));
    for (const forbidden of ["./auth.js", "../auth.js", "./router.js", "../router.js", "./index.js", "../index.js"]) expect(cliImports).not.toContain(forbidden);
  });

  it("the worker asks the one reader, once, and passes the answer to the sweep", () => {
    const worker = readFileSync(join(REPO, "apps", "worker", "src", "index.ts"), "utf8");
    expect(worker.match(/isSelfHosted\(\)/g)).toHaveLength(1);
    expect(worker).toContain("const deferredSkipsWait = isSelfHosted();");
    expect(worker).toContain("dir: process.env.PUBLIC_STATS_DIR,");
  });
});

// LAST on purpose: the control for the load markers.
describe("control — the load markers do fire", () => {
  it("importing selfhost/boot.js is seen", async () => {
    await import("../selfhost/boot.js");
    expect(marker.loads).toEqual(["selfhost/boot.js"]);
  });
});
