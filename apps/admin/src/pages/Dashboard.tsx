/**
 * Overview: platform health + the galaxy fleet + the game's live pulse —
 * plus the three safety rails an operator reaches for when something is on
 * fire (gap inventory #16/#17/#19): maintenance mode, the client version
 * gate, and the admin roster. They live on the Dashboard deliberately: these
 * are the controls you want on the page you are already staring at during an
 * incident, not three clicks into a submenu.
 */
import { useEffect, useState } from "react";
import { trpc } from "../trpc.js";
import { useConsole } from "../console.js";
import { ADMIN_ROLES, type AdminRole } from "@bbs/contracts/schemas";

/** null = no traffic in the window; 0/0 is not "0% verified". */
function pct(ratio: number | null): string {
  return ratio === null ? "—" : `${(ratio * 100).toFixed(2)}%`;
}

/** 24 hourly buckets, oldest → newest. A spam wave is a spike here before it is a complaint anywhere. */
function Sparkline({ values, color }: { values: number[]; color: string }) {
  const w = 160;
  const h = 28;
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(h - (v / max) * (h - 2) - 1).toFixed(1)}`).join(" ");
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-label={`last 24 hours: ${values.join(", ")}`} style={{ display: "block", marginTop: 6 }}>
      <polyline points={points} fill="none" stroke={color} strokeWidth="1.5" />
    </svg>
  );
}

export function Dashboard() {
  // Built-in accounts have no App Check: the server's window reads all zeros
  // there, which would look like "nothing is attesting". Say what it is.
  const builtInAccounts = useConsole().settings.authMode === "local";
  const health = trpc.admin.health.useQuery();
  const galaxies = trpc.admin.galaxies.list.useQuery();
  // The live tail: the outbox is the game's pulse. 10s poll ≈ live enough.
  const events = trpc.admin.events.recent.useQuery({ limit: 25 }, { refetchInterval: 10_000 });

  // A FORBIDDEN health probe is exactly the fresh-stack case the roster panel
  // exists for (nobody is an admin yet), and it is also what maintenance with
  // `allowAdmins: false` looks like — so the rails render ABOVE this bail-out.
  // Returning early here would hide the two controls that fix both states.
  if (health.error) {
    return (
      <>
        <h1>Dashboard</h1>
        <SafetyRails />
        <p className="error">{health.error.message}</p>
      </>
    );
  }

  return (
    <>
      <h1>Dashboard</h1>
      <SafetyRails />
      <div className="cards">
        <div className="card">
          <div className="label">Active galaxies</div>
          <div className="value">{health.data?.activeGalaxies ?? "…"}</div>
        </div>
        <div className="card">
          <div className="label">Outbox backlog</div>
          <div className="value">{health.data?.outboxBacklog ?? "…"}</div>
        </div>
        <div className="card">
          <div className="label">Oldest unprocessed</div>
          <div className="value">
            {health.data
              ? health.data.oldestUnprocessedAgeSeconds === null
                ? "—"
                : `${health.data.oldestUnprocessedAgeSeconds}s`
              : "…"}
          </div>
        </div>
        <div className="card">
          <div className="label">App Check{builtInAccounts ? "" : ` (${health.data?.appCheck.mode ?? "…"})`}</div>
          {builtInAccounts ? (
            <div className="dim" style={{ marginTop: 8 }} data-testid="app-check-not-used">not used with built-in accounts</div>
          ) : (
            <div className="value">{pct(health.data?.appCheck.verifiedRatio ?? null)}</div>
          )}
        </div>
        <div className="card">
          <div className="label">Chat messages / 24h</div>
          <div className="value">{health.data ? health.data.chat.messagesByHour.reduce((a, b) => a + b, 0) : "…"}</div>
          {health.data && <Sparkline values={health.data.chat.messagesByHour} color="var(--accent)" />}
        </div>
        <div className="card">
          <div className="label">Chat reports / 24h</div>
          <div className="value">{health.data ? health.data.chat.reportsByHour.reduce((a, b) => a + b, 0) : "…"}</div>
          {health.data && <Sparkline values={health.data.chat.reportsByHour} color="var(--warn)" />}
        </div>
      </div>

      <h2>App Check attestation</h2>
      {builtInAccounts ? (
        <p className="dim">
          Not used with built-in accounts. App Check attests Firebase clients; this server signs players in itself, so there is
          nothing to verify and nothing is wrong.
        </p>
      ) : (
        <>
          <p className="dim">
            Authenticated requests verified in the last {health.data?.appCheck.windowMinutes ?? 60} minutes — <b>this API instance only</b>
            {" "}(Cloud Run runs several). The go/no-go gate before flipping <code>APP_CHECK_ENFORCE</code> is the Cloud Logging metric over{" "}
            <code>appcheck.observe</code>; see <code>docs/runbooks/appcheck-enforcement-2026-08-05.md</code>.
            {" "}<b>onboarding</b> counts requests served unattested through the signup allowlist
            (<code>player.bootstrap</code>, <code>player.joinSeason</code>, <code>season.list</code>) — enforcement never 401s those,
            so they are outside the verified % denominator.
          </p>
          <table>
            <thead>
              <tr><th>client</th><th>verified</th><th>missing token</th><th>invalid token</th><th>onboarding</th><th>total</th><th>verified %</th></tr>
            </thead>
            <tbody>
              {(health.data?.appCheck.byFamily ?? []).map((f) => (
                <tr key={f.family}>
                  <td>{f.family}</td>
                  <td>{f.verified}</td>
                  <td>{f.missing}</td>
                  <td>{f.invalid}</td>
                  <td>{f.exempt}</td>
                  <td>{f.total}</td>
                  <td>{pct(f.verifiedRatio)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h2>Recent galaxies</h2>
      <table>
        <thead>
          <tr><th>id</th><th>status</th><th>sectors</th><th>season</th><th>players</th></tr>
        </thead>
        <tbody>
          {(galaxies.data ?? []).slice(0, 8).map((g) => (
            <tr key={g.id}>
              <td>{g.name}</td>
              <td><span className={`badge ${g.status}`}>{g.status}</span></td>
              <td>{g.sectorCount}</td>
              <td>{g.seasonStatus ?? "—"}</td>
              <td>{g.activePlayers}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Live tail</h2>
      <table>
        <thead>
          <tr><th>when</th><th>galaxy</th><th>event</th><th>channel</th><th>payload</th></tr>
        </thead>
        <tbody>
          {(events.data ?? []).map((e: NonNullable<typeof events.data>[number]) => (
            <tr key={e.id}>
              <td className="dim">{new Date(e.at).toLocaleTimeString()}</td>
              <td className="dim">{e.galaxyId ?? "—"}</td>
              <td>{e.eventType}</td>
              <td className="dim">{e.private ? "private" : "public"}</td>
              <td className="dim" style={{ maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {JSON.stringify(e.payload)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

const panel = { border: "1px solid #1d3461", borderRadius: 8, padding: 12, flex: "1 1 340px" } as const;

/** Maintenance mode + the client version gate + the admin roster, side by side. */
function SafetyRails() {
  return (
    <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 24 }}>
      <MaintenancePanel />
      <ClientGatePanel />
      <AdminRosterPanel />
    </div>
  );
}

/** #16 — the wall. One toggle, one sentence, one "do admins still play?". */
function MaintenancePanel() {
  const utils = trpc.useUtils();
  const status = trpc.admin.platform.status.useQuery(undefined, { refetchInterval: 30_000 });
  const [message, setMessage] = useState("");
  const [allowAdmins, setAllowAdmins] = useState(true);
  const [dirty, setDirty] = useState(false);

  // Hydrate the form from the server once, then leave the operator's edits alone.
  useEffect(() => {
    if (status.data && !dirty) {
      setMessage(status.data.maintenance.message);
      setAllowAdmins(status.data.maintenance.allowAdmins);
    }
  }, [status.data, dirty]);

  const set = trpc.admin.platform.setMaintenance.useMutation({
    onSuccess: () => {
      setDirty(false);
      void utils.admin.platform.status.invalidate();
    },
  });

  const on = status.data?.maintenance.enabled ?? false;
  return (
    <div style={{ ...panel, borderColor: on ? "#ff8888" : "#1d3461" }}>
      <strong>Maintenance mode</strong>{" "}
      <span className={`badge ${on ? "ended" : "active"}`}>{on ? "PLAYERS BLOCKED" : "off"}</span>
      <p className="dim" style={{ marginTop: 6 }}>
        Blocks every gameplay call with the message below. <code>player.me</code> and <code>player.bootstrap</code> stay
        open so the app shows the notice instead of raw errors; this panel and the config editor are always reachable.
      </p>
      <textarea
        style={{ width: "95%", display: "block", marginBottom: 8 }}
        rows={3}
        maxLength={500}
        placeholder="What players see while the wall is up"
        value={message}
        onChange={(e) => {
          setMessage(e.target.value);
          setDirty(true);
        }}
      />
      <label style={{ display: "block", marginBottom: 8 }}>
        <input
          type="checkbox"
          checked={allowAdmins}
          onChange={(e) => {
            setAllowAdmins(e.target.checked);
            setDirty(true);
          }}
        />{" "}
        admins can keep playing
      </label>
      <button
        disabled={set.isPending || message.trim().length === 0}
        onClick={() => set.mutate({ enabled: !on, message: message.trim(), allowAdmins })}
      >
        {on ? "Lower the wall" : "Raise the wall"}
      </button>{" "}
      {on && (
        <button
          disabled={set.isPending || message.trim().length === 0}
          onClick={() => set.mutate({ enabled: true, message: message.trim(), allowAdmins })}
        >
          Update message
        </button>
      )}
      {set.error && <p className="error">{set.error.message}</p>}
    </div>
  );
}

/** #17 — the force-update gate. Ships inert; arming it is deliberate. */
function ClientGatePanel() {
  const utils = trpc.useUtils();
  const status = trpc.admin.platform.status.useQuery();
  const [minVersion, setMinVersion] = useState("");
  const [minVersionCode, setMinVersionCode] = useState("0");
  const [updateMessage, setUpdateMessage] = useState("");
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (status.data && !dirty) {
      setMinVersion(status.data.clientGate.minVersion);
      setMinVersionCode(String(status.data.clientGate.minVersionCode));
      setUpdateMessage(status.data.clientGate.updateMessage);
    }
  }, [status.data, dirty]);

  const set = trpc.admin.platform.setClientGate.useMutation({
    onSuccess: () => {
      setDirty(false);
      void utils.admin.platform.status.invalidate();
    },
  });

  const armed = (status.data?.clientGate.minVersion ?? "0.0.0") !== "0.0.0" || (status.data?.clientGate.minVersionCode ?? 0) > 0;
  return (
    <div style={panel}>
      <strong>Client version gate</strong> <span className={`badge ${armed ? "ended" : "active"}`}>{armed ? "ARMED" : "inert"}</span>
      <p className="dim" style={{ marginTop: 6 }}>
        Clients below <code>minVersion</code> (or below the Android <code>versionCode</code>) get a blocking update
        screen. <code>0.0.0</code> / <code>0</code> = inert, which is also how you disarm. Read{" "}
        <code>docs/runbooks/platform-safety-rails.md</code> first — this can lock the whole field out.
      </p>
      <input
        style={{ width: "45%", marginRight: 8, marginBottom: 8 }}
        placeholder="minVersion (e.g. 2.0.13)"
        value={minVersion}
        onChange={(e) => {
          setMinVersion(e.target.value);
          setDirty(true);
        }}
      />
      <input
        style={{ width: "40%", marginBottom: 8 }}
        placeholder="minVersionCode"
        value={minVersionCode}
        onChange={(e) => {
          setMinVersionCode(e.target.value);
          setDirty(true);
        }}
      />
      <input
        style={{ width: "95%", display: "block", marginBottom: 8 }}
        placeholder="extra line for the update screen (optional)"
        maxLength={500}
        value={updateMessage}
        onChange={(e) => {
          setUpdateMessage(e.target.value);
          setDirty(true);
        }}
      />
      <button
        disabled={set.isPending}
        onClick={() =>
          set.mutate({
            minVersion: minVersion.trim(),
            minVersionCode: Number(minVersionCode) || 0,
            updateMessage: updateMessage.trim(),
          })
        }
      >
        Save gate
      </button>{" "}
      {armed && (
        <button
          disabled={set.isPending}
          onClick={() => set.mutate({ minVersion: "0.0.0", minVersionCode: 0, updateMessage: "" })}
        >
          Disarm
        </button>
      )}
      {set.error && <p className="error">{set.error.message}</p>}
    </div>
  );
}

/**
 * #19 — the admin roster. Before this, `admin_users` had exactly two writers:
 * the ADMIN_BOOTSTRAP_UID env seed and psql. The env seed stays (it is the
 * cold-start for a stack with no console access at all); this is the path for
 * everything after it.
 */
function AdminRosterPanel() {
  const utils = trpc.useUtils();
  const { settings } = useConsole();
  const admins = trpc.admin.admins.list.useQuery(undefined, { retry: false });
  // Only meaningful on a stack with an EMPTY roster; harmless otherwise.
  // Not asked on a self-hosted console: there the server always answers
  // "no" (the first owner is made by the setup wizard), so the box below
  // could never show.
  const bootstrap = trpc.admin.admins.bootstrapAvailable.useQuery(undefined, { retry: false, enabled: !settings.selfHosted });
  // Whom the grant box takes. Built-in accounts have no Firebase uid: an
  // account is named by its account id, which the Accounts page shows.
  const builtInAccounts = settings.authMode === "local";
  const [target, setTarget] = useState("");
  const [role, setRole] = useState<AdminRole>("admin");
  const [notes, setNotes] = useState("");

  const refresh = () => {
    void utils.admin.admins.list.invalidate();
    void utils.admin.admins.bootstrapAvailable.invalidate();
  };
  const grant = trpc.admin.admins.grant.useMutation({
    onSuccess: () => {
      setTarget("");
      setNotes("");
      refresh();
    },
  });
  const revoke = trpc.admin.admins.revoke.useMutation({ onSuccess: refresh });
  const claim = trpc.admin.admins.bootstrapSelf.useMutation({ onSuccess: refresh });

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target.trim());
  const rows = admins.data ?? [];

  return (
    <div style={panel}>
      <strong>Administrators</strong> <span className="dim">({rows.length})</span>
      {!settings.selfHosted && bootstrap.data?.available && (
        <div style={{ border: "1px solid #ff8888", borderRadius: 6, padding: 8, marginTop: 8 }}>
          <p style={{ margin: 0 }}>
            No admins exist on this stack. Self-promotion is open <b>only</b> while that is true.
          </p>
          <button disabled={claim.isPending} onClick={() => claim.mutate({ confirm: "BOOTSTRAP" })}>
            Make me the first admin
          </button>
          {claim.error && <p className="error">{claim.error.message}</p>}
        </div>
      )}
      {admins.error && <p className="error">{admins.error.message}</p>}
      <table style={{ marginTop: 8 }}>
        <thead>
          <tr>
            <th>who</th>
            <th>role</th>
            <th>since</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((a: (typeof rows)[number]) => (
            <tr key={a.userId}>
              <td>
                {a.displayName ?? "—"}
                <div className="dim" style={{ fontSize: 11 }}>
                  {a.email ?? a.userId}
                </div>
              </td>
              <td>{a.role}</td>
              <td className="dim">{new Date(a.createdAt).toLocaleDateString()}</td>
              <td>
                <button disabled={revoke.isPending || rows.length <= 1} onClick={() => revoke.mutate({ userId: a.userId })}>
                  revoke
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {revoke.error && <p className="error">{revoke.error.message}</p>}
      <div style={{ marginTop: 8 }}>
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder={builtInAccounts ? "account id, or an in-season player id" : "Firebase uid, or an in-season player id (uuid)"}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          data-testid="roster-grant-target"
        />
        {builtInAccounts && (
          <p className="dim" style={{ margin: "0 0 8px", fontSize: 11 }} data-testid="roster-grant-help">
            The account id is the short code starting with <code>l_</code> under each login name on the Accounts page. A login name
            itself is not accepted here.
          </p>
        )}
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder="notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
        <select value={role} onChange={(e) => setRole(e.target.value as typeof role)} style={{ marginRight: 8 }}>
          {[...ADMIN_ROLES].reverse().map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <button
          disabled={grant.isPending || target.trim().length === 0}
          onClick={() =>
            grant.mutate({
              ...(isUuid ? { playerId: target.trim() } : { userId: target.trim() }),
              role,
              ...(notes.trim() ? { notes: notes.trim() } : {}),
            })
          }
        >
          Grant
        </button>
        {grant.error && <p className="error">{grant.error.message}</p>}
      </div>
    </div>
  );
}
