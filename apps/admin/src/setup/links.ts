/**
 * Where things are, worked out from the console's base path — never written
 * down as an absolute path. The console is served under a base (`/admin/` in
 * the image; `import.meta.env.BASE_URL`), the game client one level up, and
 * the manual beside it.
 *
 * Pure.
 */

/** The base path with exactly one trailing slash: `/admin/`. */
export function consolePath(base: string): string {
  return `${base.replace(/\/+$/, "")}/`;
}

/**
 * Is `pathname` the address the server log names — `<base>setup` — with or
 * without a trailing slash? (Any other path under the base shows the wizard
 * too while the server is unclaimed; this is only for tidying the address bar
 * afterwards.)
 */
export function isSetupAddress(pathname: string, base: string): boolean {
  return pathname.replace(/\/+$/, "") === `${consolePath(base)}setup`;
}

export interface FinishLinks {
  /** The console. */
  console: string;
  /** The game client — null when the console is not served under a sub-path (then this page cannot know). */
  player: string | null;
  /** The sysop manual — null likewise. */
  docs: string | null;
}

export function finishLinks(base: string): FinishLinks {
  const path = consolePath(base);
  if (path === "/") return { console: path, player: null, docs: null };
  const parent = path.slice(0, path.slice(0, -1).lastIndexOf("/") + 1);
  return { console: path, player: parent, docs: `${parent}docs/` };
}
