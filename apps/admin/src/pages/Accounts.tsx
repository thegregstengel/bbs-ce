/**
 * The Accounts desk — built-in accounts on a self-hosted BBS (plan §4.2).
 *
 * Shown only when the server keeps its own accounts (`auth.methods` says
 * `local`); on the hosted game `admin.accounts.*` answers PRECONDITION_FAILED
 * and App.tsx does not mount this page.
 *
 *  · FIND: by the start of a login name, or one account by uid.
 *  · RESET CODE: the way back in for a player who forgot their password.
 *    The code is shown ONCE, in a panel the admin dismisses; it is held in
 *    this component's memory for exactly as long as the panel is open and is
 *    never written anywhere. Whoever holds it can set the account's password,
 *    so it is a takeover power — admin and owner only, and never up the
 *    ladder.
 *  · DISABLE / ENABLE: a disabled account cannot sign in or refresh, and is
 *    signed out everywhere at once.
 *  · SIGN OUT: ends every session of the account; the password is untouched.
 *
 * Every action arms first and runs on "confirm" (the console's pattern for a
 * destructive click), is audited server-side, and is gated twice: buttons are
 * greyed out with the reason (accountsGate.ts, the contract's own ladder),
 * and a refusal from the server is shown in its own words.
 *
 * What the console is sent about an account is the list row and nothing
 * else — never a password hash, a token or a session id.
 */
import { useState } from "react";
import type { AdminAccountSummary, AdminIssueResetCodeOutput } from "@bbs/contracts/schemas";
import { trpc } from "../trpc.js";
import { accountActionVerdict, mayUseAccountsDesk, type AccountAction, type Actor } from "../accountsGate.js";

type SearchBy = "loginName" | "uid";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

function Status({ account }: { account: AdminAccountSummary }) {
  if (account.disabledAt) {
    return (
      <span className="badge" style={{ color: "var(--bad)", borderColor: "var(--bad)" }} title={`since ${when(account.disabledAt)}`}>
        disabled
      </span>
    );
  }
  if (account.lockedUntil) {
    return (
      <span className="badge generating" title={`${account.failedAttempts} wrong passwords`}>
        locked until {new Date(account.lockedUntil).toLocaleTimeString()}
      </span>
    );
  }
  return <span className="badge active">active</span>;
}

/** The code, once. Dismissing it forgets it; there is no way to see it again. */
function ResetCodePanel({ issued, onDismiss }: { issued: AdminIssueResetCodeOutput; onDismiss: () => void }) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const copy = () => {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (!clipboard) {
      // No clipboard on plain HTTP at a non-local address: the code is selectable.
      setCopied("failed");
      return;
    }
    clipboard.writeText(issued.code).then(
      () => setCopied("yes"),
      () => setCopied("failed"),
    );
  };
  return (
    <div style={{ border: "1px solid var(--warn)", borderRadius: 8, padding: 12, margin: "12px 0" }} role="alert" data-testid="reset-code-panel">
      <strong>Reset code for {issued.loginName}</strong>
      <p style={{ fontSize: 22, letterSpacing: 2, margin: "10px 0", userSelect: "all" }} data-testid="reset-code">
        {issued.code}
      </p>
      <button onClick={copy} data-testid="reset-code-copy">copy</button>{" "}
      <button onClick={onDismiss} data-testid="reset-code-dismiss">I have passed it on — dismiss</button>
      {copied === "yes" && <span className="ok"> copied</span>}
      {copied === "failed" && <span className="dim"> could not copy — select the code and copy it by hand</span>}
      <p style={{ color: "var(--warn)", margin: "10px 0 0" }}>
        This code is shown once and is stored nowhere: when this panel is dismissed it is gone. Whoever holds it can set a new
        password for <b>{issued.loginName}</b>, so give it only to the account's owner, over a channel you trust. It works once and
        expires in 24 hours ({when(issued.expiresAt)}). Issuing another code replaces it.
      </p>
    </div>
  );
}

const ACTION_LABEL: Record<AccountAction, (account: AdminAccountSummary) => string> = {
  issueResetCode: () => "reset code",
  setDisabled: (account) => (account.disabledAt ? "enable" : "disable"),
  revokeSessions: () => "sign out",
};

const ACTION_CONFIRM: Record<AccountAction, (account: AdminAccountSummary) => string> = {
  issueResetCode: (a) => `Issue a one-time password reset code for ${a.loginName}?`,
  setDisabled: (a) =>
    a.disabledAt
      ? `Let ${a.loginName} sign in again?`
      : `Disable ${a.loginName}? They are signed out everywhere and cannot sign in until re-enabled.`,
  revokeSessions: (a) => `Sign ${a.loginName} out of all ${a.activeSessions} session(s)? Their password still works.`,
};

export function Accounts() {
  const me = trpc.admin.admins.me.useQuery(undefined, { retry: false });
  const actor: Actor = { role: me.data?.role ?? null, uid: me.data?.userId ?? null };
  const allowed = mayUseAccountsDesk(actor.role);

  const [searchBy, setSearchBy] = useState<SearchBy>("loginName");
  const [text, setText] = useState("");
  const term = text.trim();
  const input = term.length === 0 ? undefined : searchBy === "uid" ? { uid: term } : { loginNamePrefix: term };
  const list = trpc.admin.accounts.list.useQuery(input, { enabled: allowed, retry: false });

  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.accounts.list.invalidate();

  const [armed, setArmed] = useState<{ uid: string; action: AccountAction } | null>(null);
  const [issued, setIssued] = useState<AdminIssueResetCodeOutput | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const issue = trpc.admin.accounts.issueResetCode.useMutation({
    // Not kept by the query library a moment longer than it takes to show it.
    gcTime: 0,
    onSuccess: (result) => {
      setIssued(result);
      setDone(null);
      issue.reset();
      refresh();
    },
  });
  const setDisabled = trpc.admin.accounts.setDisabled.useMutation({
    onSuccess: (result) => {
      setDone(
        result.disabledAt
          ? `Disabled — ${result.sessionsRevoked} session(s) ended.`
          : "Enabled — the account can sign in again.",
      );
      refresh();
    },
  });
  const revoke = trpc.admin.accounts.revokeSessions.useMutation({
    onSuccess: (result) => {
      setDone(`Signed out — ${result.sessionsRevoked} session(s) ended.`);
      refresh();
    },
  });
  const pending = issue.isPending || setDisabled.isPending || revoke.isPending;
  const refusal = issue.error ?? setDisabled.error ?? revoke.error;

  const run = (account: AdminAccountSummary, action: AccountAction) => {
    setArmed(null);
    setDone(null);
    issue.reset();
    setDisabled.reset();
    revoke.reset();
    if (action === "issueResetCode") issue.mutate({ uid: account.uid });
    else if (action === "setDisabled") setDisabled.mutate({ uid: account.uid, disabled: account.disabledAt === null });
    else revoke.mutate({ uid: account.uid });
  };

  if (me.data && !allowed) {
    return (
      <>
        <h1>Accounts</h1>
        <p className="dim">
          The accounts desk is for the admin and owner roles: a reset code is the power to take an account over, so it does not sit
          with moderation. Your role is {actor.role}.
        </p>
      </>
    );
  }

  const rows = list.data ?? [];

  return (
    <>
      <h1>Accounts</h1>
      <p className="dim">
        Built-in accounts on this server. The login name is what a player signs in with; it is not the captain name and it never
        changes.
      </p>

      <div style={{ display: "flex", gap: 8, maxWidth: 560, margin: "12px 0" }}>
        <select value={searchBy} onChange={(e) => setSearchBy(e.target.value as SearchBy)} style={{ width: 200 }} aria-label="search by">
          <option value="loginName">login name starts with</option>
          <option value="uid">account uid is</option>
        </select>
        <input
          placeholder={searchBy === "uid" ? "l_…" : "all accounts"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="search accounts"
          data-testid="accounts-search"
        />
      </div>

      {issued && <ResetCodePanel issued={issued} onDismiss={() => setIssued(null)} />}
      {refusal && (
        <p className="error" role="alert" data-testid="accounts-refusal">
          {refusal.data?.code === "FORBIDDEN" ? "Refused: " : ""}
          {refusal.message}
        </p>
      )}
      {done && <p className="ok" data-testid="accounts-done">{done}</p>}
      {list.error && <p className="error">{list.error.message}</p>}

      <table data-testid="accounts-table">
        <thead>
          <tr>
            <th>login name</th>
            <th>created</th>
            <th>status</th>
            <th>sessions</th>
            <th>last used</th>
            <th>reset code</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((account) => (
            <tr key={account.uid} data-testid={`account-${account.loginName}`}>
              <td>
                <strong>{account.loginName}</strong>
                {account.consoleRole && <span className="badge" style={{ marginLeft: 6 }}>{account.consoleRole}</span>}
                {account.uid === actor.uid && <span className="dim"> · you</span>}
                <div className="dim" style={{ fontSize: 11 }}>
                  {account.displayName ?? "no captain yet"} · {account.uid}
                </div>
              </td>
              <td className="dim">{new Date(account.createdAt).toLocaleDateString()}</td>
              <td><Status account={account} /></td>
              <td>{account.activeSessions}</td>
              <td className="dim">{when(account.lastUsedAt)}</td>
              <td className="dim">{account.resetCodeExpiresAt ? `unused, until ${when(account.resetCodeExpiresAt)}` : "—"}</td>
              <td style={{ whiteSpace: "nowrap" }}>
                {armed?.uid === account.uid ? (
                  <>
                    <span style={{ whiteSpace: "normal" }}>{ACTION_CONFIRM[armed.action](account)} </span>
                    <button className="danger" disabled={pending} onClick={() => run(account, armed.action)} data-testid="confirm">
                      confirm
                    </button>{" "}
                    <button onClick={() => setArmed(null)}>cancel</button>
                  </>
                ) : (
                  (["issueResetCode", "setDisabled", "revokeSessions"] as const).map((action) => {
                    const verdict = accountActionVerdict(actor, account, action);
                    return (
                      <span key={action}>
                        <button
                          className={action === "issueResetCode" ? "" : "danger"}
                          disabled={!verdict.allowed || pending}
                          title={verdict.allowed ? undefined : verdict.reason}
                          onClick={() => setArmed({ uid: account.uid, action })}
                          data-testid={`${action}-${account.loginName}`}
                        >
                          {ACTION_LABEL[action](account)}
                        </button>{" "}
                      </span>
                    );
                  })
                )}
              </td>
            </tr>
          ))}
          {list.isSuccess && rows.length === 0 && (
            <tr>
              <td colSpan={7} className="dim">No account matches.</td>
            </tr>
          )}
        </tbody>
      </table>
      {rows.length >= 50 && <p className="dim">Showing the first 50 — narrow the search to see others.</p>}
    </>
  );
}
