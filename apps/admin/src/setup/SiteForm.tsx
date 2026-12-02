/**
 * The BBS's own settings as a form — name, sysop contact, message of the
 * day, sign-up policy and (for the invite-code policy only) the invite code.
 * One form, used twice: step 2 of the setup wizard and the console's Site
 * page.
 *
 * Reads the settings in effect with `admin.site.get` and writes the whole
 * object with `admin.config.set` (`scope: "global"`, `key: "site"`) — the one
 * config write path: validated, versioned, audited (with the invite code kept
 * out of the audit row) and picked up by the running server at once.
 *
 * Both calls are admin-and-owner only. The invite code is shown here because
 * the sysop has to be able to read it to hand it out; a lower role never
 * reaches this form (the Site page checks the role first) and the server
 * would refuse it anyway.
 */
import { useEffect, useState, type FormEvent } from "react";
import { SIGN_UP_POLICIES, type SignUpPolicy } from "@bbs/domain";
import { trpc } from "../trpc.js";
import {
  GENERATED_INVITE_CODE_LENGTH,
  SITE_KEY,
  SITE_SCOPE,
  generateInviteCode,
  hasProblems,
  initialSiteFields,
  sitePayload,
  siteProblems,
  siteProblemsFromServer,
  type SiteConfig,
  type SiteProblems,
} from "./siteForm.js";

const POLICY_TEXT: Record<SignUpPolicy, { label: string; note: string }> = {
  open: { label: "Open", note: "anyone who can reach this BBS can create an account" },
  code: { label: "Invite code", note: "only people you gave the code to can create an account" },
  closed: { label: "Closed", note: "nobody can create an account" },
};

export interface SiteFormProps {
  /** Wizard: suggestions in the empty fields, a name is asked for, and "skip for now" is offered. */
  forWizard: boolean;
  submitLabel: string;
  onSaved?: () => void;
  onSkip?: () => void;
}

export function SiteForm({ forWizard, submitLabel, onSaved, onSkip }: SiteFormProps) {
  const utils = trpc.useUtils();
  const stored = trpc.admin.site.get.useQuery(undefined, { retry: false, refetchOnWindowFocus: false });
  const save = trpc.admin.config.set.useMutation();
  const [fields, setFields] = useState<SiteConfig | null>(null);
  const [problems, setProblems] = useState<SiteProblems>({});
  const [saved, setSaved] = useState(false);

  // Fill the form from the server once, then leave the sysop's edits alone.
  useEffect(() => {
    if (stored.data && fields === null) setFields(initialSiteFields(stored.data, forWizard));
  }, [stored.data, fields, forWizard]);

  if (stored.error) {
    return (
      <p className="error" role="alert">
        {stored.error.message}
      </p>
    );
  }
  if (fields === null) return <p className="dim">…</p>;

  const set = (patch: Partial<SiteConfig>) => {
    setFields({ ...fields, ...patch });
    setSaved(false);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const payload = sitePayload(fields);
    const found = siteProblems(payload);
    if (forWizard && payload.name === "" && found.name === undefined) {
      found.name = 'Give your BBS a name — or press "Skip for now" and name it later.';
    }
    setProblems(found);
    if (hasProblems(found)) return;
    save.mutate(
      { scope: SITE_SCOPE, key: SITE_KEY, value: payload, changeNote: forWizard ? "Set in the setup wizard" : "Changed on the Site page" },
      {
        onSuccess: () => {
          setFields(payload);
          setSaved(true);
          void utils.admin.site.get.invalidate();
          void utils.site.info.invalidate();
          onSaved?.();
        },
        onError: (error) => setProblems(siteProblemsFromServer(error.message)),
      },
    );
  };

  const problem = (field: keyof SiteProblems) =>
    problems[field] ? (
      <p className="error setup-field-error" role="alert" data-testid={`site-error-${field}`}>
        {problems[field]}
      </p>
    ) : null;

  return (
    <form onSubmit={submit} className="site-form" data-testid="site-form" noValidate>
      <label htmlFor="site-name">BBS name</label>
      <input id="site-name" value={fields.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Rusty Nebula BBS" />
      <p className="dim setup-hint">Shown on the game's sign-in screen.</p>
      {problem("name")}

      <label htmlFor="site-contact">How players reach you</label>
      <input id="site-contact" value={fields.sysopContact} onChange={(e) => set({ sysopContact: e.target.value })} placeholder="e.g. sysop@example.com, or your handle on a chat server" />
      <p className="dim setup-hint">Shown to players who need help — for instance when they forget a password. Leave empty to show nothing.</p>
      {problem("sysopContact")}

      <label htmlFor="site-motd">Message of the day</label>
      <textarea id="site-motd" className="site-motd" rows={3} value={fields.motd} onChange={(e) => set({ motd: e.target.value })} />
      <p className="dim setup-hint">A line or two on the sign-in screen. Leave empty for none.</p>
      {problem("motd")}

      <label>Who may create an account</label>
      <div className="setup-sizes" role="radiogroup" aria-label="Who may create an account">
        {SIGN_UP_POLICIES.map((policy) => (
          <label key={policy} className={fields.signUp === policy ? "chosen" : ""}>
            <input type="radio" name="site-sign-up" value={policy} checked={fields.signUp === policy} onChange={() => set({ signUp: policy })} data-testid={`site-signup-${policy}`} />
            <span>
              <b>{POLICY_TEXT[policy].label}</b> <span className="dim">· {POLICY_TEXT[policy].note}</span>
            </span>
          </label>
        ))}
      </div>
      {problem("signUp")}

      {fields.signUp === "code" && (
        <>
          <label htmlFor="site-invite-code">Invite code</label>
          <div className="site-invite">
            <input id="site-invite-code" autoComplete="off" spellCheck={false} value={fields.inviteCode} onChange={(e) => set({ inviteCode: e.target.value })} />
            <button
              type="button"
              onClick={() => set({ inviteCode: generateInviteCode(crypto.getRandomValues(new Uint8Array(GENERATED_INVITE_CODE_LENGTH))) })}
              data-testid="site-invite-generate"
            >
              Generate
            </button>
          </div>
          <p className="dim setup-hint">
            Everyone you invite types this same code when they create an account. 6-64 characters, no spaces; capitals matter. Change it
            if it gets out.
          </p>
          {problem("inviteCode")}
        </>
      )}

      <div className="setup-actions">
        <button type="submit" disabled={save.isPending} data-testid="site-save">
          {save.isPending ? "Saving…" : submitLabel}
        </button>{" "}
        {onSkip && (
          <button type="button" onClick={onSkip} disabled={save.isPending} data-testid="site-skip">
            Skip for now
          </button>
        )}
        {saved && !forWizard && (
          <span className="ok" role="status" data-testid="site-saved">
            {" "}
            Saved. Players see the change the next time they load the game.
          </span>
        )}
      </div>
      {problem("form")}
    </form>
  );
}
