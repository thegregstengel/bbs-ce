/**
 * The sign-in wall, and the wall a signed-in account that is not a console
 * user sees.
 *
 * Firebase mode: the Google button, exactly as it was.
 *
 * Local mode (a self-hosted BBS): a login name and a password — the account
 * a sysop plays with is the account they administer with. There is no
 * sign-up here; accounts are made in the game client. A wrong password shows
 * the server's one sentence and sends one request (the `auth.*` calls are
 * never retried).
 */
import { useState, type FormEvent, type ReactNode } from "react";
import { currentPageAddress, shouldWarnPlainHttp } from "@web-client/src/utils/plainHttpWarning";
import { useConsole } from "./console.js";
import { accountLabel, type ConsoleUser } from "./auth/types.js";

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Sign-in failed. Please try again.";
}

/**
 * The warning a form that takes a password shows when the page is plain HTTP
 * on an address that is not local or private. One copy: the sign-in form and
 * the setup wizard's claim form both render this.
 */
export function PlainHttpWarning() {
  const address = currentPageAddress();
  if (address === null || !shouldWarnPlainHttp(address)) return null;
  return (
    <div className="role-banner" style={{ borderColor: "var(--bad)", color: "var(--bad)" }} data-testid="plain-http-warning">
      <b>This connection is not encrypted.</b> This BBS is being served over plain HTTP. Your login name and password would cross
      the network unprotected. Use a password you use nowhere else, and turn on HTTPS.
    </div>
  );
}

function LocalSignInForm() {
  const { auth } = useConsole();
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !loginName.trim() || !password) return;
    setBusy(true);
    setError(null);
    auth
      .signInWithPassword(loginName.trim(), password)
      .catch((cause: unknown) => setError(message(cause)))
      .finally(() => {
        setBusy(false);
        setPassword("");
      });
  };

  return (
    <form onSubmit={submit} style={{ maxWidth: 320, margin: "0 auto", textAlign: "left" }} data-testid="local-sign-in">
      <PlainHttpWarning />
      <label htmlFor="console-login-name">Login name</label>
      <input
        id="console-login-name"
        name="username"
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        value={loginName}
        onChange={(e) => setLoginName(e.target.value)}
      />
      <label htmlFor="console-password">Password</label>
      <input
        id="console-password"
        name="password"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <div style={{ marginTop: 16 }}>
        <button type="submit" disabled={busy || !loginName.trim() || !password} data-testid="local-sign-in-submit">
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="dim" style={{ marginTop: 16 }}>
        Sign in with the account you use in the game. Only accounts on this server's console roster get in.
      </p>
    </form>
  );
}

export function LoginWall({ title, notice }: { title: ReactNode; notice?: string | null }) {
  const { auth } = useConsole();
  return (
    <div className="login-wall">
      <h1>{title}</h1>
      <p className="dim">{window.location.host}</p>
      {notice && (
        <p className="role-banner" style={{ maxWidth: 420, margin: "0 auto 16px", textAlign: "left" }} role="status" data-testid="wall-notice">
          {notice}
        </p>
      )}
      {auth.mode === "local" ? <LocalSignInForm /> : <button onClick={() => void auth.signInWithGoogle()}>Sign in with Google</button>}
    </div>
  );
}

/** Signed in, but not on the console roster: say so, and offer the way out. */
export function NotAConsoleUser({ title, user }: { title: ReactNode; user: ConsoleUser }) {
  const { auth } = useConsole();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="login-wall" data-testid="not-a-console-user">
      <h1>{title}</h1>
      <p>
        <b>{accountLabel(user)}</b> is not a console user.
      </p>
      <p className="dim">
        This account can play the game but has no role on this server's console. An owner can grant one (Dashboard → Administrators).
      </p>
      <button onClick={() => void auth.signOut().catch((cause: unknown) => setError(message(cause)))} data-testid="sign-out">
        Sign out
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
