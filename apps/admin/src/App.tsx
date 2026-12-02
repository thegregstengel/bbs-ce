/**
 * The console shell — login wall, sidebar, page switch. Pages are the five
 * operator jobs the decision named: overview, galaxies (+ world patches),
 * config, audit, seasons.
 */
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { NO_CONSOLE_EXTRAS, useConsole, type ConsoleExtras } from "./console.js";
import { accountLabel, type ConsoleUser } from "./auth/types.js";
import { localAuthApi } from "./auth/local.js";
import { LoginWall, NotAConsoleUser } from "./LoginWall.js";
import { Accounts } from "./pages/Accounts.js";
import { Dashboard } from "./pages/Dashboard.js";
import { Galaxies } from "./pages/Galaxies.js";
import { GalaxyDetail } from "./pages/GalaxyDetail.js";
import { ConfigEditor } from "./pages/ConfigEditor.js";
import { Audit } from "./pages/Audit.js";
import { Seasons } from "./pages/Seasons.js";
import { Moderation } from "./pages/Moderation.js";
import { Bans } from "./pages/Bans.js";
import { Records } from "./pages/Records.js";
import { Players } from "./pages/Players.js";
import { Sectors } from "./pages/Sectors.js";
import { Logs, type LogFilter } from "./pages/Logs.js";
import { Feedback } from "./pages/Feedback.js";
import { Feed } from "./pages/Feed.js";
import { Broadcast } from "./pages/Broadcast.js";
import { Events } from "./pages/Events.js";
import { Pacing } from "./pages/Pacing.js";
import { Retention } from "./pages/Retention.js";
import { Economy } from "./pages/Economy.js";
import { trpc } from "./trpc.js";
import { ToastHost } from "./toast.js";
import { adminRoleAtLeast, type AdminRole } from "@bbs/contracts/schemas";

/** Which universe this page points at: the official environment, or nothing on a self-hosted BBS. */
function EnvBadge({ environment }: { environment: "prod" | "staging" | null }) {
  if (!environment) return null;
  const prod = environment === "prod";
  return (
    <span
      style={{
        padding: "2px 8px",
        borderRadius: 4,
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: 1,
        background: prod ? "#5c1a1a" : "#123a2a",
        color: prod ? "#ff8888" : "#64ffda",
        border: `1px solid ${prod ? "#ff8888" : "#2a6a52"}`,
      }}
    >
      {prod ? "PROD" : "STAGING"}
    </span>
  );
}

type Page =
  | { name: "dashboard" }
  | { name: "galaxies" }
  | { name: "galaxy"; id: string }
  | { name: "config" }
  | { name: "audit" }
  | { name: "seasons" }
  | { name: "moderation" }
  | { name: "bans" }
  | { name: "records" }
  | { name: "players" }
  | { name: "sectors" }
  | { name: "logs"; filter?: LogFilter }
  | { name: "feedback" }
  | { name: "feed" }
  | { name: "broadcast" }
  | { name: "events" }
  | { name: "pacing" }
  | { name: "retention" }
  | { name: "economy" }
  | { name: "accounts" }
  | { name: "site" };

// Page ↔ URL hash: refresh keeps your place, back/forward work, galaxy
// detail links are shareable. Logs deep-link filters stay ephemeral by
// design (they're payloads, not addresses).
const PAGE_NAMES: ReadonlyArray<Page["name"]> = [
  "dashboard", "galaxies", "galaxy", "config", "audit", "seasons",
  "moderation", "bans", "records", "players", "sectors", "logs", "feedback", "feed", "broadcast", "events", "pacing", "retention", "economy", "accounts", "site",
];

function pageToHash(page: Page): string {
  return page.name === "galaxy" ? `#galaxy/${encodeURIComponent(page.id)}` : `#${page.name}`;
}

function hashToPage(hash: string): Page {
  const raw = hash.replace(/^#/, "");
  if (raw.startsWith("galaxy/")) return { name: "galaxy", id: decodeURIComponent(raw.slice("galaxy/".length)) };
  return PAGE_NAMES.includes(raw as Page["name"]) && raw !== "galaxy" ? ({ name: raw } as Page) : { name: "dashboard" };
}

export function App() {
  const { auth, settings, selfHost } = useConsole();
  const [user, setUser] = useState<ConsoleUser | null | undefined>(undefined);
  const [page, setPageState] = useState<Page>(() => hashToPage(window.location.hash));

  const setPage = (next: Page) => {
    setPageState(next);
    const hash = pageToHash(next);
    if (window.location.hash !== hash) window.history.pushState(null, "", hash);
  };

  // Back/forward (and hand-edited hashes) drive the page too.
  useEffect(() => {
    const onNav = () => setPageState(hashToPage(window.location.hash));
    window.addEventListener("popstate", onNav);
    window.addEventListener("hashchange", onNav);
    return () => {
      window.removeEventListener("popstate", onNav);
      window.removeEventListener("hashchange", onNav);
    };
  }, []);

  // What one account loaded must never be shown to the next: when the
  // signed-in account changes (sign-out, or another account signs in — in
  // this tab or, in local mode, in the game tab) every cached answer is
  // dropped before the new account's first render. Nothing is dropped at
  // page load, when there is nothing cached.
  const queryClient = useQueryClient();
  const lastUid = useRef<string | null | undefined>(undefined);
  useEffect(
    () =>
      auth.onChange((next) => {
        const uid = next?.uid ?? null;
        if (lastUid.current !== undefined && lastUid.current !== uid) queryClient.clear();
        lastUid.current = uid;
        setUser(next);
      }),
    [auth, queryClient],
  );

  // The roster row behind this login — badge in the sidebar, and a banner
  // when the role can't write, so a viewer/moderator learns it before the
  // first refused click (the toast catches that click regardless).
  const me = trpc.admin.admins.me.useQuery(undefined, { enabled: !!user, retry: false });
  const role: AdminRole | null = me.data?.role ?? null;

  // Local mode only (off on the hosted console, which makes the same requests
  // it always did): does this server keep built-in accounts? Then there is an
  // Accounts desk. Asked through the plain `auth.*` wire, not the tRPC batch.
  //
  // A signed-in account that is not on the roster is told so. (There used to
  // be an exception while the roster was empty — the Dashboard's "make me the
  // first admin". A self-hosted server refuses that door; its first owner is
  // made by the setup wizard, which the gate below shows instead.)
  const local = auth.mode === "local";
  const methods = useQuery({
    queryKey: ["console", "auth.methods"],
    queryFn: () => localAuthApi().methods(),
    enabled: local && !!user,
    staleTime: Infinity,
  });
  const hasAccountsDesk = local && methods.data?.mode === "local";
  const notOnRoster = local && me.error?.data?.code === "FORBIDDEN";

  const title = (
    <>
      {settings.selfHosted ? "BBS CONSOLE" : "BBS2 CONSOLE"} <EnvBadge environment={settings.environment} />
    </>
  );

  // The console as it always was. On a self-hosted console the setup gate
  // decides whether this or the setup wizard is on screen, and hands over the
  // few things only it knows (`extras`); the hosted console calls it directly.
  const consoleView = (extras: ConsoleExtras) => {
    if (user === undefined) return <div className="login-wall">…</div>;
    if (user === null) return <LoginWall title={title} notice={extras.wallNotice} />;
    if (notOnRoster) return <NotAConsoleUser title={title} user={user} />;

    const nav = (name: Page["name"]) => (
      <a className={page.name === name ? "active" : ""} onClick={() => setPage({ name } as Page)}>
        {name}
      </a>
    );
    const hasSiteDesk = extras.hasSiteDesk && selfHost !== null;
    const SitePage = selfHost?.SitePage;

    return (
    <>
      <nav>
        <div className="brand">{title}</div>
        {nav("dashboard")}
        {nav("galaxies")}
        {nav("seasons")}
        {nav("economy")}
        {nav("config")}
        {nav("players")}
        {hasAccountsDesk && nav("accounts")}
        {hasSiteDesk && role && adminRoleAtLeast(role, "admin") && nav("site")}
        {nav("pacing")}
        {nav("sectors")}
        {nav("logs")}
        {nav("retention")}
        {nav("events")}
        {nav("feed")}
        {nav("broadcast")}
        {nav("feedback")}
        {nav("records")}
        {nav("moderation")}
        {nav("bans")}
        {nav("audit")}
        <div className="spacer" />
        <div className="who">
          {accountLabel(user)}
          {role && <span className={`role role-${role}`}>{role}</span>}
        </div>
        <a onClick={() => void auth.signOut()}>sign out</a>
      </nav>
      <main>
        {role && !adminRoleAtLeast(role, "admin") && (
          <div className="role-banner">
            {role === "viewer"
              ? "Read-only console: the viewer role can inspect everything and change nothing."
              : "Moderator console: reports, message and feed removals, pins, feedback and mail. Operations (config, seasons, sectors, bans, events) need the admin role."}
          </div>
        )}
        {extras.banner}
        <ToastHost />
        {page.name === "dashboard" && <Dashboard />}
        {page.name === "galaxies" && <Galaxies onOpen={(id) => setPage({ name: "galaxy", id })} />}
        {page.name === "galaxy" && <GalaxyDetail id={page.id} onBack={() => setPage({ name: "galaxies" })} />}
        {page.name === "config" && <ConfigEditor />}
        {page.name === "audit" && <Audit />}
        {page.name === "seasons" && <Seasons />}
        {page.name === "moderation" && <Moderation />}
        {page.name === "bans" && <Bans />}
        {page.name === "records" && <Records />}
        {page.name === "players" && <Players onViewLog={(filter) => setPage({ name: "logs", filter })} />}
        {page.name === "sectors" && <Sectors onViewLog={(filter) => setPage({ name: "logs", filter })} />}
        {page.name === "logs" && <Logs key={JSON.stringify(page.filter ?? {})} initialFilter={page.filter} />}
        {page.name === "feedback" && <Feedback />}
        {page.name === "feed" && <Feed />}
        {page.name === "broadcast" && <Broadcast />}
        {page.name === "events" && <Events />}
        {page.name === "pacing" && <Pacing />}
        {page.name === "retention" && <Retention />}
        {page.name === "economy" && <Economy />}
        {page.name === "accounts" && (hasAccountsDesk ? <Accounts /> : <AccountsUnavailable loading={local && methods.isLoading} />)}
        {page.name === "site" && (hasSiteDesk && SitePage ? <SitePage /> : <SiteUnavailable />)}
      </main>
    </>
    );
  };

  if (!selfHost) return consoleView(NO_CONSOLE_EXTRAS);
  const Gate = selfHost.Gate;
  return (
    <Gate title={title} user={user} role={role} roleLoading={!!user && me.isLoading} goTo={(name) => setPage({ name })}>
      {consoleView}
    </Gate>
  );
}

/** `#site` typed by hand on a console that has no BBS settings to edit (the hosted game). */
function SiteUnavailable() {
  return (
    <>
      <h1>Site</h1>
      <p className="dim">This server has no BBS settings to edit here.</p>
    </>
  );
}

/** `#accounts` typed by hand on a server with no built-in accounts (the hosted game). */
function AccountsUnavailable({ loading }: { loading: boolean }) {
  return (
    <>
      <h1>Accounts</h1>
      <p className="dim">{loading ? "…" : "This server does not use built-in accounts, so there are none to manage here."}</p>
    </>
  );
}
