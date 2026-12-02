/**
 * The backend seam.
 *
 * This started life (nextgen plan §S2) as a per-galaxy router between the v1
 * Firebase callables and the BBS2 tRPC backend. Phase 5b deleted the callable
 * side — there is exactly one backend now, so `isPg()` is always true.
 *
 * What survives is `isPg()`, which screens still consult for synchronous
 * render-time feature checks. Collapsing those call sites is its own change;
 * nothing here reaches a second backend.
 */
export function isPg(): boolean {
  return true;
}

export { trpc } from "./trpc";
