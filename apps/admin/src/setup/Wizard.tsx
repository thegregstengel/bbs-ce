/**
 * The setup wizard's screens (plan §6.1): a sysop reads one line in the
 * server log, opens `/admin/setup`, and in three steps has a claimed, named
 * BBS with a galaxy to play in.
 *
 *   1. Claim         the setup code → the first owner (ClaimStep)
 *   2. Name the BBS  the `site` settings (SiteForm.tsx, shared with the Site page)
 *   3. First season  the existing `season.create`, then a finish screen
 *
 * The logic of each step lives beside this file in plain modules with tests
 * (claimForm.ts, siteForm.ts, seasonForm.ts, screens.ts); what is here is the
 * markup and the state of the fields.
 *
 * NOTHING SECRET LEAVES THE FIELDS. The setup code and the password are held
 * in component state for as long as the form is open, sent once in a request
 * body, and never written to the address bar, to browser storage or to a log.
 */
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SetupStatusOutput } from "@bbs/contracts/schemas";
import { useConsole, type ConsolePageName } from "../console.js";
import { accountLabel, type ConsoleUser } from "../auth/types.js";
import { localAuthApi } from "../auth/local.js";
import { PlainHttpWarning } from "../LoginWall.js";
import { trpc } from "../trpc.js";
import {
  checkFirebaseClaim,
  checkLocalClaim,
  claimAsSignedInAccount,
  claimWithNewAccount,
  limitsFromMethods,
  type ClaimOutcome,
  type ClaimProblems,
} from "./claimForm.js";
import {
  SIZE_OPTIONS,
  buildIsDeferred,
  checkSeason,
  initialSeasonFields,
  maxPlayersOf,
  randomSeed,
  sectorsOf,
  slugFromName,
  type SeasonFields,
  type SeasonProblems,
} from "./seasonForm.js";
import { chooseStep, type Step } from "./screens.js";
import type { SetupApi } from "./setupApi.js";
import { SiteForm } from "./SiteForm.js";
import { finishLinks } from "./links.js";
import type { StatusState } from "./screens.js";

const STEPS = ["Claim this server", "Name your BBS", "Create the first season"] as const;

/** The wizard's page frame: the console's title, where in the three steps this is, and the step. */
export function SetupFrame({ title, step, heading, children }: { title: ReactNode; step?: 1 | 2 | 3; heading?: string; children: ReactNode }) {
  return (
    <div className="setup" data-testid="setup-wizard">
      <div className="setup-brand">{title}</div>
      <p className="dim">{window.location.host}</p>
      {step !== undefined && (
        <ol className="setup-steps" aria-label="Setup steps">
          {STEPS.map((label, index) => (
            <li key={label} className={index + 1 === step ? "current" : index + 1 < step ? "done" : ""} aria-current={index + 1 === step ? "step" : undefined}>
              {index + 1}. {label}
            </li>
          ))}
        </ol>
      )}
      {heading && <h1 data-testid="setup-heading">{heading}</h1>}
      {children}
    </div>
  );
}

function FieldError({ text, id }: { text: string | undefined; id: string }) {
  return text ? (
    <p className="error setup-field-error" role="alert" data-testid={id}>
      {text}
    </p>
  ) : null;
}

// ---------------------------------------------------------------------------
// Step 1 — claim

export interface ClaimStepProps {
  title: ReactNode;
  api: SetupApi;
  authMode: "local" | "firebase";
  user: ConsoleUser | null;
  /** True while a claim is being sent (the gate keeps this form on screen meanwhile). */
  onBusy: (busy: boolean) => void;
  /** The server is claimed. `signInProblem` is set when the owner still has to sign in by hand. */
  onClaimed: (signInProblem: string | null) => Promise<void>;
  /** The code was refused: the gate re-reads `setup.status` (the server may have been claimed meanwhile). */
  onCodeRefused: () => Promise<void>;
}

export function ClaimStep(props: ClaimStepProps) {
  return (
    <SetupFrame title={props.title} step={1} heading="Claim this server">
      <p>
        This BBS has no owner yet. The server printed a one-time <b>setup code</b> in its log when it started — a line beginning{" "}
        <code>BBS SETUP</code>. Enter that code here to become the owner.
      </p>
      {props.authMode === "local" ? <LocalClaimForm {...props} /> : <FirebaseClaimForm {...props} />}
      <p className="dim setup-note">
        The code works once. Too many wrong tries and it stops working: restart the server, or run <code>bbs setup-code</code> on it,
        for a new one.
      </p>
    </SetupFrame>
  );
}

function useClaimSubmit({ onBusy, onClaimed, onCodeRefused }: Pick<ClaimStepProps, "onBusy" | "onClaimed" | "onCodeRefused">) {
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<ClaimProblems>({});
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<ClaimOutcome>) => {
    setBusy(true);
    onBusy(true);
    setError(null);
    setProblems({});
    try {
      const outcome = await work();
      if (outcome.kind === "claimed") await onClaimed(null);
      else if (outcome.kind === "claimedSignInFailed") await onClaimed(outcome.message);
      else if (outcome.kind === "signInFirst") setError("Sign in first, then enter the setup code.");
      else {
        const { refusal } = outcome;
        if (refusal.field) setProblems({ [refusal.field]: refusal.message });
        else setError(refusal.message);
        if (refusal.codeRefused) await onCodeRefused();
      }
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };
  return { busy, problems, setProblems, error, run };
}

function LocalClaimForm({ api, onBusy, onClaimed, onCodeRefused }: ClaimStepProps) {
  const { auth } = useConsole();
  // What THIS server enforces for login names and passwords; the contract's numbers until it answers.
  const methods = useQuery({ queryKey: ["console", "auth.methods"], queryFn: () => localAuthApi().methods(), staleTime: Infinity, retry: false });
  const limits = limitsFromMethods(methods.data);

  const [code, setCode] = useState("");
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [captainName, setCaptainName] = useState("");
  const { busy, problems, setProblems, error, run } = useClaimSubmit({ onBusy, onClaimed, onCodeRefused });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const checked = checkLocalClaim({ code, loginName, password, confirmation, captainName }, limits);
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    void run(() => claimWithNewAccount({ api, auth }, checked.input));
  };

  return (
    <form onSubmit={submit} data-testid="setup-claim" noValidate>
      <PlainHttpWarning />
      <label htmlFor="setup-code">Setup code</label>
      <input
        id="setup-code"
        name="setup-code"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        placeholder="XXXX-XXXX-XXXX-XXXX"
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      <FieldError text={problems.code} id="setup-error-code" />

      <h2>Your owner account</h2>
      <p className="dim">This is the account you will sign in with — here in the console, and in the game.</p>
      <label htmlFor="setup-login-name">Login name</label>
      <input
        id="setup-login-name"
        name="username"
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        value={loginName}
        onChange={(e) => setLoginName(e.target.value)}
      />
      <p className="dim setup-hint">
        {limits.loginName.minLength}-{limits.loginName.maxLength} characters: letters, digits, "_" or "-". It cannot be changed later.
      </p>
      <FieldError text={problems.loginName} id="setup-error-loginName" />

      <label htmlFor="setup-password">Password</label>
      <input id="setup-password" name="new-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <p className="dim setup-hint">At least {limits.password.minLength} characters.</p>
      <FieldError text={problems.password} id="setup-error-password" />

      <label htmlFor="setup-password-again">Password again</label>
      <input
        id="setup-password-again"
        name="new-password-again"
        type="password"
        autoComplete="new-password"
        value={confirmation}
        onChange={(e) => setConfirmation(e.target.value)}
      />
      <FieldError text={problems.confirmation} id="setup-error-confirmation" />

      <label htmlFor="setup-captain-name">Captain name</label>
      <input id="setup-captain-name" name="captain-name" autoComplete="off" value={captainName} onChange={(e) => setCaptainName(e.target.value)} />
      <p className="dim setup-hint">The name other players see in the game. You can change it later.</p>
      <FieldError text={problems.captainName} id="setup-error-captainName" />

      <div className="setup-actions">
        <button type="submit" disabled={busy} data-testid="setup-claim-submit">
          {busy ? "Claiming…" : "Claim this server"}
        </button>
      </div>
      <FieldError text={error ?? undefined} id="setup-error" />
    </form>
  );
}

/** Bring-your-own Firebase: sign in first, then the code (and a captain name if the account has none). */
function FirebaseClaimForm({ api, user, onBusy, onClaimed, onCodeRefused }: ClaimStepProps) {
  const { auth } = useConsole();
  const [code, setCode] = useState("");
  const [captainName, setCaptainName] = useState("");
  const [signInError, setSignInError] = useState<string | null>(null);
  const { busy, problems, setProblems, error, run } = useClaimSubmit({ onBusy, onClaimed, onCodeRefused });

  if (!user) {
    return (
      <div data-testid="setup-claim-sign-in">
        <p>First sign in with the Google account that should own this BBS. Then you will be asked for the setup code.</p>
        <div className="setup-actions">
          <button
            onClick={() => {
              setSignInError(null);
              auth.signInWithGoogle().catch((cause: unknown) => setSignInError(cause instanceof Error && cause.message ? cause.message : "Sign-in failed. Please try again."));
            }}
          >
            Sign in with Google
          </button>
        </div>
        <FieldError text={signInError ?? undefined} id="setup-error" />
      </div>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const checked = checkFirebaseClaim({ code, captainName });
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    void run(() => claimAsSignedInAccount({ api, auth }, checked.input));
  };

  return (
    <form onSubmit={submit} data-testid="setup-claim" noValidate>
      <p>
        Signed in as <b>{accountLabel(user)}</b>. This account will become the owner.{" "}
        <a onClick={() => void auth.signOut()} style={{ cursor: "pointer", textDecoration: "underline" }}>
          Use another account
        </a>
      </p>
      <label htmlFor="setup-code">Setup code</label>
      <input
        id="setup-code"
        name="setup-code"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        placeholder="XXXX-XXXX-XXXX-XXXX"
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      <FieldError text={problems.code} id="setup-error-code" />
      <label htmlFor="setup-captain-name">Captain name (only if this account has never played here)</label>
      <input id="setup-captain-name" name="captain-name" autoComplete="off" value={captainName} onChange={(e) => setCaptainName(e.target.value)} />
      <p className="dim setup-hint">The name other players see in the game. Leave it empty if this account already has a captain.</p>
      <FieldError text={problems.captainName} id="setup-error-captainName" />
      <div className="setup-actions">
        <button type="submit" disabled={busy} data-testid="setup-claim-submit">
          {busy ? "Claiming…" : "Claim this server"}
        </button>
      </div>
      <FieldError text={error ?? undefined} id="setup-error" />
    </form>
  );
}

// ---------------------------------------------------------------------------
// Steps 2 and 3, the building state and the finish screen — for a signed-in admin

export interface ContinueSetupProps {
  title: ReactNode;
  status: SetupStatusOutput;
  refreshStatus: () => Promise<StatusState>;
  /** Leave the wizard for the console (optionally a particular page). */
  onLeave: (page?: ConsolePageName) => void;
}

export function ContinueSetup({ title, status, refreshStatus, onLeave }: ContinueSetupProps) {
  const { auth } = useConsole();
  const site = trpc.admin.site.get.useQuery(undefined, { retry: false, refetchOnWindowFocus: false });
  const [siteStepDone, setSiteStepDone] = useState(false);
  const [backToSite, setBackToSite] = useState(false);

  const siteNamed = site.data ? site.data.name !== "" : site.error ? false : null;
  const step: Step | null = chooseStep({ status, siteNamed, siteStepDone, backToSite });

  const leave = (
    <p className="dim setup-note">
      <a onClick={() => onLeave()} style={{ cursor: "pointer", textDecoration: "underline" }} data-testid="setup-leave">
        Not now — open the console
      </a>
      {" · "}
      <a onClick={() => void auth.signOut()} style={{ cursor: "pointer", textDecoration: "underline" }}>
        sign out
      </a>
    </p>
  );

  if (step === null) return <div className="login-wall">…</div>;

  if (step === "site") {
    return (
      <SetupFrame title={title} step={2} heading="Name your BBS">
        <p>
          You are the owner. Now tell players what this place is called and who runs it. All of this can be changed later on the
          console's <b>Site</b> page.
        </p>
        <SiteForm
          forWizard
          submitLabel="Save and continue"
          onSaved={() => {
            setSiteStepDone(true);
            setBackToSite(false);
          }}
          onSkip={() => {
            setSiteStepDone(true);
            setBackToSite(false);
          }}
        />
        {leave}
      </SetupFrame>
    );
  }

  if (step === "season") {
    return (
      <SetupFrame title={title} step={3} heading="Create the first season">
        <SeasonStep refreshStatus={refreshStatus} onBack={() => setBackToSite(true)} />
        {leave}
      </SetupFrame>
    );
  }

  if (step === "building") {
    return (
      <SetupFrame title={title} step={3} heading="Building your galaxy">
        <Building />
        {leave}
      </SetupFrame>
    );
  }

  return (
    <SetupFrame title={title} heading="Your BBS is ready">
      <Finish onLeave={onLeave} />
    </SetupFrame>
  );
}

function SeasonStep({ refreshStatus, onBack }: { refreshStatus: () => Promise<StatusState>; onBack: () => void }) {
  const seed = useMemo(() => randomSeed(crypto.getRandomValues(new Uint8Array(8))), []);
  const [fields, setFields] = useState<SeasonFields>(() => initialSeasonFields(seed));
  const [problems, setProblems] = useState<SeasonProblems>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = trpc.season.create.useMutation();
  const set = (patch: Partial<SeasonFields>) => setFields((current) => ({ ...current, ...patch }));

  const sectors = sectorsOf(fields);
  const deferred = sectors !== null && buildIsDeferred(sectors);
  const suggestedCap = maxPlayersOf({ ...fields, maxPlayers: "" });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return; // one create at a time
    const checked = checkSeason(fields);
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    setProblems({});
    setError(null);
    setBusy(true);
    create.mutate(checked.input, {
      onSettled: async (_data, failure) => {
        // Whatever happened, `setup.status` now says where things stand: a
        // season (the finish screen), a galaxy being built (the building
        // screen), or neither (this form, with the server's reason).
        await refreshStatus();
        if (failure) setError(failure.message);
        setBusy(false);
      },
    });
  };

  return (
    <form onSubmit={submit} data-testid="setup-season" noValidate>
      <p>
        A season is one galaxy that everyone on your BBS plays in together. Pick a name and a size; you can run more seasons later
        from the console's Seasons page.
      </p>

      <label htmlFor="setup-season-name">Galaxy name</label>
      <input id="setup-season-name" value={fields.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Rusty Nebula" disabled={busy} />
      <FieldError text={problems.name} id="setup-error-name" />

      <label>Size</label>
      <div className="setup-sizes" role="radiogroup" aria-label="Galaxy size">
        {SIZE_OPTIONS.map((option) => (
          <label key={option.choice} className={fields.size === option.choice ? "chosen" : ""}>
            <input
              type="radio"
              name="setup-season-size"
              value={option.choice}
              checked={fields.size === option.choice}
              onChange={() => set({ size: option.choice })}
              disabled={busy}
              data-testid={`setup-size-${option.choice}`}
            />
            <span>
              <b>{option.label}</b>
              {option.sectorCount !== null && ` — ${option.sectorCount.toLocaleString("en-US")} sectors, up to ${option.maxPlayers?.toLocaleString("en-US")} players`}
              <span className="dim"> · {option.buildNote}</span>
            </span>
          </label>
        ))}
      </div>
      {fields.size === "custom" && (
        <>
          <label htmlFor="setup-season-sectors">Sectors</label>
          <input id="setup-season-sectors" inputMode="numeric" value={fields.customSectors} onChange={(e) => set({ customSectors: e.target.value })} disabled={busy} />
          <p className="dim setup-hint">
            Up to 5,000 sectors the galaxy is built while you wait (seconds). Above that it is built in the background and takes a few
            minutes.
          </p>
          <FieldError text={problems.customSectors} id="setup-error-customSectors" />
        </>
      )}

      <label htmlFor="setup-season-players">Player cap</label>
      <input
        id="setup-season-players"
        inputMode="numeric"
        value={fields.maxPlayers}
        onChange={(e) => set({ maxPlayers: e.target.value })}
        placeholder={suggestedCap !== null ? String(suggestedCap) : ""}
        disabled={busy}
      />
      <p className="dim setup-hint">How many captains may join this season. Leave empty for the size's own number{suggestedCap !== null ? ` (${suggestedCap.toLocaleString("en-US")})` : ""}.</p>
      <FieldError text={problems.maxPlayers} id="setup-error-maxPlayers" />

      <label>Length</label>
      <div className="setup-sizes">
        <label className={fields.openEnded ? "chosen" : ""}>
          <input type="radio" name="setup-season-length" checked={fields.openEnded} onChange={() => set({ openEnded: true })} disabled={busy} />
          <span>
            <b>Open-ended</b> <span className="dim">· runs until you end it from the console</span>
          </span>
        </label>
        <label className={!fields.openEnded ? "chosen" : ""}>
          <input type="radio" name="setup-season-length" checked={!fields.openEnded} onChange={() => set({ openEnded: false })} disabled={busy} data-testid="setup-length-days" />
          <span>
            <b>A set number of days</b> <span className="dim">· ends by itself, with final standings</span>
          </span>
        </label>
      </div>
      {!fields.openEnded && (
        <>
          <label htmlFor="setup-season-days">Days</label>
          <input id="setup-season-days" inputMode="numeric" value={fields.durationDays} onChange={(e) => set({ durationDays: e.target.value })} disabled={busy} />
          <FieldError text={problems.durationDays} id="setup-error-durationDays" />
        </>
      )}

      <details className="setup-advanced">
        <summary>Advanced</summary>
        <label htmlFor="setup-season-id">Season id</label>
        <input
          id="setup-season-id"
          value={fields.id}
          onChange={(e) => set({ id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })}
          placeholder={slugFromName(fields.name)}
          disabled={busy}
        />
        <p className="dim setup-hint">A short name used in addresses and logs: lowercase letters, digits and dashes. Leave empty to make it from the galaxy name.</p>
        <FieldError text={problems.id} id="setup-error-id" />
        <label htmlFor="setup-season-seed">Galaxy seed</label>
        <input id="setup-season-seed" value={fields.seed} onChange={(e) => set({ seed: e.target.value })} disabled={busy} />
        <p className="dim setup-hint">The same seed and size always build the same galaxy. A random one has been chosen for you.</p>
        <FieldError text={problems.seed} id="setup-error-seed" />
        <label className="setup-check">
          <input type="checkbox" checked={fields.pvpEnabled} onChange={(e) => set({ pvpEnabled: e.target.checked })} disabled={busy} /> Players can attack
          each other (can be changed later on the galaxy's page)
        </label>
      </details>

      <div className="setup-actions">
        <button type="submit" disabled={busy} data-testid="setup-season-submit">
          {busy ? "Building your galaxy…" : "Create the season"}
        </button>{" "}
        <button type="button" onClick={onBack} disabled={busy}>
          Back
        </button>
      </div>
      {busy && (
        <p className="dim" role="status" data-testid="setup-season-busy">
          {deferred
            ? "Handing the galaxy to the builder…"
            : "Building your galaxy now. Keep this page open — a small galaxy takes a few seconds, a medium one about fifteen."}
        </p>
      )}
      <FieldError text={error ?? undefined} id="setup-error" />
    </form>
  );
}

function Building() {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  const waited = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return (
    <div data-testid="setup-building" role="status">
      <p>
        A galaxy this size is built in the background. The builder picks it up within a minute and then needs a minute or two of work,
        so <b>this can take a few minutes</b>.
      </p>
      <p>
        This page checks every few seconds and moves on by itself when the galaxy is ready. You can close it and come back — the build
        carries on without it.
      </p>
      <p className="dim">Waiting here for {waited}…</p>
    </div>
  );
}

function Finish({ onLeave }: { onLeave: (page?: ConsolePageName) => void }) {
  const links = finishLinks(import.meta.env.BASE_URL);
  const origin = window.location.origin;
  const site = trpc.admin.site.get.useQuery(undefined, { retry: false, refetchOnWindowFocus: false });
  const invite = site.data?.signUp === "code";
  const closed = site.data?.signUp === "closed";
  return (
    <div data-testid="setup-finish">
      <p>The server has an owner, and there is a galaxy to play in. Setup is done.</p>

      <h2>Where things are</h2>
      <ul className="setup-links">
        {links.player && (
          <li>
            <b>The game</b> — what you give your players:{" "}
            <a href={links.player} data-testid="setup-link-player">
              {origin}
              {links.player}
            </a>
          </li>
        )}
        <li>
          <b>This console</b>:{" "}
          <a href={links.console} data-testid="setup-link-console">
            {origin}
            {links.console}
          </a>
        </li>
        {links.docs && (
          <li>
            <b>The sysop manual</b>:{" "}
            <a href={links.docs} data-testid="setup-link-docs">
              {origin}
              {links.docs}
            </a>
          </li>
        )}
      </ul>

      <h2>Before anything else: back it up</h2>
      <p>
        Everything this BBS knows — accounts, the galaxy, your settings — is on the server's <b>data volume</b>, together with the{" "}
        <b>signing key</b> that keeps people signed in. Back both up, and keep the copies somewhere else. Without the data there is no
        BBS to restore; without the key everyone is signed out. The manual's backup page shows how.
      </p>

      <h2>What to do next</h2>
      <ul className="setup-links">
        <li>
          <b>Invite players.</b>{" "}
          {invite
            ? "Sign-up needs your invite code: send people the game's address and the code. Both are on the Site page."
            : closed
              ? "Sign-up is closed, so nobody can join yet. Open it, or switch to an invite code, on the Site page."
              : "Sign-up is open: send people the game's address and they can create an account."}
        </li>
        <li>
          <b>Play.</b> Open the game and sign in with the login name and password you just chose — your owner account is a player too.
        </li>
        <li>
          <b>Look at the Accounts page.</b> Every account on this BBS is listed there; it is where you help someone who forgot their
          password.
        </li>
      </ul>

      <div className="setup-actions">
        <button onClick={() => onLeave()} data-testid="setup-finish-console">
          Open the console
        </button>{" "}
        <button onClick={() => onLeave("accounts")}>Accounts</button> <button onClick={() => onLeave("site")}>Site</button>
      </div>
    </div>
  );
}
