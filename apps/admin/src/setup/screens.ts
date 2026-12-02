/**
 * Which screen a console page shows — the setup wizard, or the console as it
 * always was (sign-in wall, "not a console user", the shell).
 *
 * Decided from four things and nothing else:
 *   - is this a self-hosted console at all (the build flavour / the server's
 *     runtime settings — NEVER by probing: the hosted console does not ask
 *     `setup.status`, where it would only be told NOT_FOUND);
 *   - what `setup.status` said;
 *   - who is signed in;
 *   - whether that account is on the console roster, and with which role.
 *
 *   hosted                                   → the console, always
 *   self-hosted, server has no `setup.*`     → the console (a built-in-accounts
 *                                              server that is not SELF_HOSTED)
 *   unclaimed                                → the claim form, WHOEVER is or is
 *                                              not signed in — so the sign-in
 *                                              wall and "not a console user"
 *                                              never show on an unclaimed server
 *   claimed, no season yet                   → signed out: the sign-in wall
 *                                              (never the claim form);
 *                                              admin or owner: the remaining
 *                                              steps; anyone else: the console
 *   claimed, has a season                    → the console
 *
 * Pure.
 */
import { adminRoleAtLeast, type AdminRole, type SetupStatusOutput } from "@bbs/contracts/schemas";

export type StatusState =
  | { kind: "loading" }
  /** The server answered NOT_FOUND: it has no setup step. */
  | { kind: "absent" }
  /** The server could not be asked. */
  | { kind: "unreachable"; message: string }
  | { kind: "known"; status: SetupStatusOutput };

/** The signed-in account: not known yet, nobody, or somebody. */
export type Who = "loading" | "signedOut" | "signedIn";

/** That account's place on the console roster. */
export type Roster = { kind: "loading" } | { kind: "notOnRoster" } | { kind: "role"; role: AdminRole };

export type Screen =
  /** The console as it always was; App.tsx picks the wall, the refusal or the shell. */
  | "console"
  | "loading"
  /** `setup.status` could not be read: say so, offer to try again. */
  | "unreachable"
  /** Step 1. */
  | "claim"
  /** Steps 2 and 3, the building state and the finish screen. */
  | "continue";

export interface ScreenInput {
  selfHosted: boolean;
  status: StatusState;
  who: Who;
  roster: Roster;
  /** The owner finished (or is finishing) the wizard in this page: keep showing it until they leave. */
  finishing?: boolean;
  /** The admin chose "open the console" instead of continuing, in this page. */
  dismissed?: boolean;
}

export function chooseScreen(input: ScreenInput): Screen {
  if (!input.selfHosted) return "console";
  const { status } = input;
  if (status.kind === "loading") return "loading";
  if (status.kind === "absent") return "console";
  if (status.kind === "unreachable") return "unreachable";

  if (!status.status.claimed) return "claim";

  const unfinished = !status.status.hasSeason;
  if (!unfinished && !input.finishing) return "console";
  if (input.dismissed) return "console";

  if (input.who === "loading") return "loading";
  if (input.who === "signedOut") return "console"; // the sign-in wall — never the claim form
  if (input.roster.kind === "loading") return "loading";
  if (input.roster.kind === "role" && adminRoleAtLeast(input.roster.role, "admin")) return "continue";
  return "console"; // "not a console user", or a viewer's / moderator's console
}

export type Step = "site" | "season" | "building" | "finish";

export interface StepInput {
  status: SetupStatusOutput;
  /** The BBS has a name saved (`admin.site.get`), or null while that is not known yet. */
  siteNamed: boolean | null;
  /** Step 2 was saved or skipped in this page. */
  siteStepDone: boolean;
  /** The admin asked to go back to step 2 from step 3. */
  backToSite: boolean;
}

/** Which of the remaining steps to show an admin. Null = wait (the site settings are still loading). */
export function chooseStep(input: StepInput): Step | null {
  const { status } = input;
  if (status.hasSeason) return "finish";
  // A galaxy being built wins over both forms: no second create while one is running.
  if (status.building) return "building";
  if (input.backToSite) return "site";
  if (input.siteStepDone) return "season";
  if (input.siteNamed === null) return null;
  return input.siteNamed ? "season" : "site";
}

/** How often to ask `setup.status` again, in milliseconds; null = do not. */
export function statusPollMs(status: StatusState): number | null {
  if (status.kind !== "known") return null;
  // A galaxy is being built: gently, and stop when it is done.
  if (status.status.building && !status.status.hasSeason) return 3_000;
  // Unclaimed: somebody else may claim it while this form is open.
  if (!status.status.claimed) return 20_000;
  return null;
}
