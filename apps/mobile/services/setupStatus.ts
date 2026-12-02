/**
 * Is this self-hosted BBS ready to be played on? — the public `setup.status`
 * query (plan §6.1), turned into the one thing a screen needs to know.
 *
 * A fresh BBS goes through three states before there is a game to join:
 *
 *   unclaimed   nobody owns the server yet; the sysop has a setup code to enter
 *   noSeason    it has an owner, but no galaxy has been created
 *   building    a large galaxy is being generated in the background
 *   ready       there is (or has been) a season: the normal screens apply
 *
 * Only a self-hosted page asks. On the hosted game `setup.status` does not
 * exist, and nothing here is called (`src/hooks/useSetupPhase.ts` checks
 * `isSelfHosted()` first).
 *
 * Pure parsing plus one fetch; the polling lives in the hook.
 */
import { NoSuchProcedureError, publicQuery, type PublicFetch } from "./selfHostApi";

export type SetupPhase = "unclaimed" | "noSeason" | "building" | "ready";

/**
 * A `setup.status` answer → the phase. Read defensively: only a literal
 * `false` means "not yet", so an answer this build does not understand reads
 * as `ready` and the player gets the normal screens rather than a dead end.
 */
export function setupPhaseOf(data: unknown): SetupPhase {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return "ready";
  const status = data as Record<string, unknown>;
  if (status.claimed === false) return "unclaimed";
  if (status.hasSeason === false) return status.building === true ? "building" : "noSeason";
  return "ready";
}

/**
 * Ask the server. Rejects when it could not be asked — the caller decides
 * what that means. A server that has no `setup.status` at all (it answers
 * 404: not a self-hosted server, whatever the page was told) has no set-up to
 * wait for: `ready`, and the asking stops.
 */
export async function fetchSetupPhase(fetchImpl?: PublicFetch): Promise<SetupPhase> {
  try {
    return setupPhaseOf(await publicQuery("setup.status", fetchImpl));
  } catch (err) {
    if (err instanceof NoSuchProcedureError) return "ready";
    throw err;
  }
}
