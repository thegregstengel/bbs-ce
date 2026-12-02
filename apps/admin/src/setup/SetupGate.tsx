/**
 * The setup gate — on a self-hosted console, decides whether the page shows
 * the setup wizard or the console as it always was, and wraps the latter.
 *
 * It sits ABOVE the sign-in wall: an unclaimed server has no account to sign
 * in with, so `/admin/setup` — and any other `/admin/…` address — shows the
 * claim form while `setup.status` says nobody owns the server. Which screen
 * shows is decided in screens.ts (pure, tested); this component keeps the
 * state that function is given and nothing more.
 *
 * `setup.status` is asked once at load, then again only while it can change
 * without this page doing anything: every 20 s while unclaimed (someone else
 * may claim it), every 3 s while a galaxy is being built. It is held in this
 * component's own state — not in the query cache, which is emptied whenever
 * the signed-in account changes.
 *
 * The hosted console never mounts this (it is given no self-hosted pages), so
 * it never asks `setup.status`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adminRoleAtLeast } from "@bbs/contracts/schemas";
import { useConsole, type ConsoleExtras, type SetupGateProps } from "../console.js";
import { trpc } from "../trpc.js";
import { chooseScreen, statusPollMs, type Roster, type StatusState, type Who } from "./screens.js";
import { SetupApiError, createSetupApi, type SetupApi } from "./setupApi.js";
import { ClaimStep, ContinueSetup, SetupFrame } from "./Wizard.js";
import { consolePath, isSetupAddress } from "./links.js";

/** Ask `setup.status`, and keep asking while the answer can change by itself. */
function useSetupStatus(api: SetupApi): { state: StatusState; refresh: () => Promise<StatusState> } {
  const [state, setState] = useState<StatusState>({ kind: "loading" });
  const alive = useRef(true);

  const refresh = useCallback(async (): Promise<StatusState> => {
    let next: StatusState;
    try {
      next = { kind: "known", status: await api.status() };
    } catch (error) {
      next =
        error instanceof SetupApiError && error.kind === "absent"
          ? { kind: "absent" }
          : { kind: "unreachable", message: error instanceof Error ? error.message : "Could not reach the server." };
    }
    if (alive.current) {
      // One failed poll does not throw away what is known.
      setState((previous) => (next.kind === "unreachable" && previous.kind === "known" ? previous : next));
    }
    return next;
  }, [api]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  const pollMs = statusPollMs(state);
  useEffect(() => {
    if (pollMs === null) return;
    const timer = setInterval(() => void refresh(), pollMs);
    return () => clearInterval(timer);
  }, [pollMs, refresh]);

  return { state, refresh };
}

const ALREADY_CLAIMED = "This server has already been claimed. Sign in with the owner's account.";

export function SetupGate({ title, user, role, roleLoading, goTo, children }: SetupGateProps) {
  const { settings } = useConsole();
  const api = useMemo(() => createSetupApi({ baseUrl: () => settings.apiUrl }), [settings.apiUrl]);
  const { state, refresh } = useSetupStatus(api);
  const utils = trpc.useUtils();

  /** The claim form is mid-submit: keep it on screen whatever a poll says meanwhile. */
  const [claiming, setClaiming] = useState(false);
  /** This page has shown the remaining steps: keep the wizard up through the finish screen. */
  const [inWizard, setInWizard] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [wallNotice, setWallNotice] = useState<string | null>(null);
  /** This page saw the server unclaimed; and whether the claim was made here. */
  const sawUnclaimed = useRef(false);
  const claimedHere = useRef(false);

  const who: Who = user === undefined ? "loading" : user === null ? "signedOut" : "signedIn";
  const roster: Roster = roleLoading ? { kind: "loading" } : role ? { kind: "role", role } : { kind: "notOnRoster" };
  const chosen = chooseScreen({ selfHosted: settings.selfHosted, status: state, who, roster, finishing: inWizard, dismissed });
  const screen = claiming ? "claim" : chosen;

  useEffect(() => {
    if (screen === "continue") setInWizard(true);
  }, [screen]);

  // Signing out ends the wizard for this page; the next account starts clean.
  useEffect(() => {
    if (user === null) {
      setInWizard(false);
      setDismissed(false);
    }
  }, [user]);

  // The server was unclaimed when this page opened and somebody else claimed it.
  const claimed = state.kind === "known" ? state.status.claimed : null;
  useEffect(() => {
    if (claimed === false) sawUnclaimed.current = true;
    if (claimed === true && sawUnclaimed.current && !claimedHere.current) {
      sawUnclaimed.current = false;
      setWallNotice((current) => current ?? ALREADY_CLAIMED);
    }
  }, [claimed]);

  // `/admin/setup` is where the server log sends a sysop. Once the console
  // itself is on screen that address has done its job: put the console's own
  // address in the bar, so its hash links and a later reload are the usual ones.
  useEffect(() => {
    if (screen !== "console" || user === undefined) return;
    if (isSetupAddress(window.location.pathname, import.meta.env.BASE_URL)) {
      window.history.replaceState(null, "", `${consolePath(import.meta.env.BASE_URL)}${window.location.hash}`);
    }
  }, [screen, user]);

  if (screen === "loading") return <div className="login-wall">…</div>;

  if (screen === "unreachable") {
    return (
      <SetupFrame title={title}>
        <p className="error" role="alert" data-testid="setup-unreachable">
          {state.kind === "unreachable" ? state.message : "Could not reach the server."}
        </p>
        <button onClick={() => void refresh()}>Try again</button>
      </SetupFrame>
    );
  }

  if (screen === "claim") {
    return (
      <ClaimStep
        title={title}
        api={api}
        authMode={state.kind === "known" ? state.status.authMode : settings.authMode}
        user={user ?? null}
        onBusy={setClaiming}
        onClaimed={async (signInProblem) => {
          claimedHere.current = true;
          if (signInProblem) setWallNotice(signInProblem);
          else setInWizard(true);
          // The roster just gained its first row: whatever was cached about "me" is stale.
          void utils.admin.admins.me.invalidate();
          await refresh();
        }}
        onCodeRefused={async () => {
          // One answer covers "wrong", "used up" and "already claimed": ask which world we are in.
          await refresh();
        }}
      />
    );
  }

  if (screen === "continue" && state.kind === "known") {
    return (
      <ContinueSetup
        title={title}
        status={state.status}
        refreshStatus={refresh}
        onLeave={(page) => {
          setInWizard(false);
          setDismissed(true);
          if (isSetupAddress(window.location.pathname, import.meta.env.BASE_URL) || page) {
            window.history.replaceState(null, "", `${consolePath(import.meta.env.BASE_URL)}${window.location.hash}`);
          }
          goTo(page ?? "dashboard");
        }}
      />
    );
  }

  const serverIsSelfHosted = state.kind === "known";
  const extras: ConsoleExtras = {
    wallNotice,
    hasSiteDesk: serverIsSelfHosted,
    banner: serverIsSelfHosted && role && adminRoleAtLeast(role, "admin") ? <UnnamedBanner onOpen={() => goTo("site")} /> : null,
  };
  return <>{children(extras)}</>;
}

/** For an admin of a BBS that was never given a name: one line, and the way to the Site page. */
function UnnamedBanner({ onOpen }: { onOpen: () => void }) {
  const info = trpc.site.info.useQuery(undefined, { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 });
  if (!info.data || info.data.name !== null) return null;
  return (
    <div className="role-banner" data-testid="unnamed-bbs">
      This BBS has no name yet — players see "this BBS".{" "}
      <a onClick={onOpen} style={{ cursor: "pointer", textDecoration: "underline" }}>
        Name it on the Site page
      </a>
      .
    </div>
  );
}
