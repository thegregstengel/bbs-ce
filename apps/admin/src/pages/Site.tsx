/**
 * The Site page — a self-hosted BBS's own settings after setup: its name,
 * how to reach the sysop, the message of the day and who may create an
 * account. The same form as step 2 of the setup wizard (setup/SiteForm.tsx).
 *
 * Self-hosted consoles only: this file is reachable from the self-hosted
 * entry and not from the hosted one. Admin and owner only — a viewer or a
 * moderator is told so here, and is never shown the invite code (the server
 * refuses them `admin.site.get`, and blanks the code in the config list).
 */
import { adminRoleAtLeast } from "@bbs/contracts/schemas";
import { trpc } from "../trpc.js";
import { SiteForm } from "../setup/SiteForm.js";

export function Site() {
  const me = trpc.admin.admins.me.useQuery(undefined, { retry: false });
  const role = me.data?.role ?? null;
  return (
    <>
      <h1>Site</h1>
      {role === null ? (
        <p className="dim">{me.error ? me.error.message : "…"}</p>
      ) : !adminRoleAtLeast(role, "admin") ? (
        <p className="dim" data-testid="site-needs-admin">
          Changing this BBS's name, message of the day and sign-up settings needs the admin role.
        </p>
      ) : (
        <div className="site-page">
          <p className="dim">What this BBS tells players about itself, and who may create an account. Changes take effect at once.</p>
          <SiteForm forWizard={false} submitLabel="Save" />
        </div>
      )}
    </>
  );
}
