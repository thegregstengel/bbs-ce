/** One galaxy: entity counts, the season XP dial, the pass ledger, and the World Patches panel. */
import { useState } from "react";
import { adminRoleAtLeast, XP_MULTIPLIER_MAX, XP_MULTIPLIER_MIN } from "@bbs/contracts/schemas";
import { trpc } from "../trpc.js";
import { GenerationProgress } from "../components/GenerationProgress.js";

/** Mirrors the server's xpMultiplierValue: in range, at most two decimals. */
function validMultiplier(raw: string): number | null {
  const v = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(v) || v < XP_MULTIPLIER_MIN || v > XP_MULTIPLIER_MAX) return null;
  if (Math.abs(v * 100 - Math.round(v * 100)) > 1e-6) return null;
  return v;
}

/**
 * Dominion (#390/#391) — both boards (season + recent window, solo + corp)
 * and this galaxy's pinned scoring rules. PREVIEW = accrues and shows, but
 * no award / countdown story / season-score term until a season pins the
 * rules at creation.
 */
function DominionPanel({ galaxyId }: { galaxyId: string }) {
  const q = trpc.admin.galaxies.dominion.useQuery({ galaxyId, limit: 25 });
  const d = q.data;
  const n = (v: number) => v.toLocaleString();
  return (
    <>
      <h2>Dominion {d ? (d.rules.dominionCounts ? "(counting)" : "(preview)") : ""}</h2>
      <p className="dim">
        Accrues every 4h tick: {d ? `${n(d.rules.pointsPerPort)}/port, ${n(d.rules.pointsPerStructureLevel)}/planet structure level, ${n(d.rules.pointsPerStarbase)}/starbase` : "…"}.
        Corp = Σ current members. Recent window: {d?.rules.recentWindowDays ?? "…"} days. One season score: {d ? (d.rules.unifiedScore ? "on" : "off") : "…"};
        economy awards: {d ? (d.rules.economyAwards ? "on" : "off") : "…"}. Last accrual: {d?.lastBoundaryAt ? new Date(d.lastBoundaryAt).toLocaleString() : "never"}.
      </p>
      {q.error && <p className="error">{q.error.message}</p>}
      <div className="grid">
        <div className="mono-scroll">
          <table>
            <thead>
              <tr><th>#</th><th>captain</th><th>season</th><th>recent</th></tr>
            </thead>
            <tbody>
              {(d?.players ?? []).map((p, i) => (
                <tr key={p.playerId}>
                  <td>{i + 1}</td>
                  <td>{p.handle}</td>
                  <td>{n(p.season)}</td>
                  <td className="dim">{n(p.recent)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mono-scroll">
          <table>
            <thead>
              <tr><th>#</th><th>corp</th><th>members</th><th>season</th><th>recent</th></tr>
            </thead>
            <tbody>
              {(d?.corps ?? []).map((c, i) => (
                <tr key={c.corpId}>
                  <td>{i + 1}</td>
                  <td>{c.corpName}</td>
                  <td>{c.members}</td>
                  <td>{n(c.season)}</td>
                  <td className="dim">{n(c.recent)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

/**
 * THE season XP dial (#334) — galaxies.config.xpMultiplier, the only
 * sanctioned mid-season pacing knob. Everyone sees it; admin+ can turn it,
 * armed by typing the galaxy NAME. Takes effect live (pg_notify), no redeploy.
 */
function XpDial({ galaxyId, galaxyName, current }: { galaxyId: string; galaxyName: string | undefined; current: number | undefined }) {
  const me = trpc.admin.admins.me.useQuery(undefined, { retry: false });
  const canWrite = !!me.data && adminRoleAtLeast(me.data.role, "admin");
  const utils = trpc.useUtils();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState("");
  const set = trpc.admin.galaxies.setXpMultiplier.useMutation({
    onSuccess: () => {
      setEditing(false);
      setConfirm("");
      setReason("");
      void utils.admin.galaxies.inspect.invalidate({ galaxyId });
    },
  });
  const parsed = validMultiplier(value);
  const armed = parsed !== null && parsed !== current && !!galaxyName && confirm === galaxyName && !set.isPending;

  return (
    <>
      <h2>Season XP dial</h2>
      <p className="dim">
        <code>xpMultiplier</code> scales every XP faucet in this galaxy — the only sanctioned mid-season pacing dial.
        Changes apply live to all instances (no redeploy) and land in the audit log.
      </p>
      <div className="cards">
        <div className="card">
          <div className="label">xpMultiplier</div>
          <div className="value">{current === undefined ? "…" : `${current}×`}</div>
        </div>
      </div>
      {canWrite && !editing && (
        <div style={{ marginTop: 10 }}>
          <button
            onClick={() => {
              setValue(current !== undefined ? String(current) : "1");
              setConfirm("");
              set.reset();
              setEditing(true);
            }}
          >
            change multiplier…
          </button>
        </div>
      )}
      {canWrite && editing && (
        <div style={{ maxWidth: 480, marginTop: 10 }}>
          <label>new multiplier ({XP_MULTIPLIER_MIN}–{XP_MULTIPLIER_MAX}, two decimals)</label>
          <input
            type="number"
            step="0.01"
            min={XP_MULTIPLIER_MIN}
            max={XP_MULTIPLIER_MAX}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          {value !== "" && parsed === null && (
            <p className="error">must be {XP_MULTIPLIER_MIN}–{XP_MULTIPLIER_MAX} with at most two decimals</p>
          )}
          <label>reason (optional, goes in the audit log)</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          {parsed !== null && current !== undefined && parsed !== current && (
            <p className="dim">
              {current}× → {parsed}× for every player in this galaxy, effective immediately.
            </p>
          )}
          <label>type the galaxy NAME ("{galaxyName ?? "…"}") to arm</label>
          <input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={galaxyName} />
          <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
            <button
              disabled={!armed}
              onClick={() =>
                parsed !== null &&
                set.mutate({ galaxyId, value: parsed, confirmName: confirm, ...(reason.trim() ? { reason: reason.trim() } : {}) })
              }
            >
              {set.isPending ? "setting…" : "set multiplier"}
            </button>
            <button onClick={() => setEditing(false)} disabled={set.isPending}>
              cancel
            </button>
          </div>
        </div>
      )}
      {set.error && <p className="error">{set.error.message}</p>}
      {set.data && !editing && (
        <p className="ok">
          xpMultiplier {set.data.before}× → {set.data.after}× (live)
        </p>
      )}
    </>
  );
}

/**
 * THE PvP switch — galaxies.pvp_enabled, read by every ship-to-ship attack
 * and planet siege at the moment it is attempted. Everyone sees it; admin+
 * can flip it behind an explicit "are you sure" step (no name-typed confirm:
 * the reverse flip restores the exact prior state). Lands in the audit log.
 */
function PvpSwitch({ galaxyId, galaxyName, current }: { galaxyId: string; galaxyName: string | undefined; current: boolean | null | undefined }) {
  const me = trpc.admin.admins.me.useQuery(undefined, { retry: false });
  const canWrite = !!me.data && adminRoleAtLeast(me.data.role, "admin");
  const utils = trpc.useUtils();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const set = trpc.admin.galaxies.setPvpEnabled.useMutation({
    onSuccess: () => {
      setConfirming(false);
      setReason("");
      void utils.admin.galaxies.inspect.invalidate({ galaxyId });
    },
  });
  const known = typeof current === "boolean";
  const next = !current;

  return (
    <>
      <h2>PvP switch</h2>
      <p className="dim">
        Off refuses every player-versus-player ship attack, fleet strike and planet siege in this galaxy. Federation
        space is protected either way. Mines, limpets and port capture are NOT covered by this switch.
      </p>
      <div className="cards">
        <div className="card">
          <div className="label">PvP</div>
          <div className="value">{known ? (current ? "enabled" : "disabled") : "…"}</div>
        </div>
      </div>
      {canWrite && known && !confirming && (
        <div style={{ marginTop: 10 }}>
          <button
            onClick={() => {
              set.reset();
              setConfirming(true);
            }}
          >
            {current ? "turn PvP off…" : "turn PvP on…"}
          </button>
        </div>
      )}
      {canWrite && known && confirming && (
        <div style={{ maxWidth: 480, marginTop: 10 }}>
          <p>
            Turn PvP <strong>{next ? "ON" : "OFF"}</strong> for every player in {galaxyName ?? galaxyId}? It applies to
            the very next attack — {next ? "captains outside Federation space become attackable at once" : "attacks already resolved are not undone"}.
          </p>
          <label>reason (optional, goes in the audit log)</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
            <button
              disabled={set.isPending}
              onClick={() => set.mutate({ galaxyId, enabled: next, ...(reason.trim() ? { reason: reason.trim() } : {}) })}
            >
              {set.isPending ? "switching…" : next ? "yes, turn PvP on" : "yes, turn PvP off"}
            </button>
            <button onClick={() => setConfirming(false)} disabled={set.isPending}>
              cancel
            </button>
          </div>
        </div>
      )}
      {set.error && <p className="error">{set.error.message}</p>}
      {set.data && !confirming && (
        <p className="ok">
          {set.data.changed
            ? `PvP ${set.data.before ? "enabled" : "disabled"} → ${set.data.after ? "enabled" : "disabled"} (live)`
            : `PvP was already ${set.data.after ? "enabled" : "disabled"} — nothing changed`}
        </p>
      )}
    </>
  );
}

export function GalaxyDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const inspect = trpc.admin.galaxies.inspect.useQuery({ galaxyId: id });
  const ledger = trpc.admin.passes.ledger.useQuery({ galaxyId: id });
  const catalog = trpc.admin.passes.catalog.useQuery();
  const utils = trpc.useUtils();

  const [pass, setPass] = useState("landmarks");
  const [version, setVersion] = useState("v1");
  const [params, setParams] = useState("{}");
  const patch = trpc.admin.passes.patch.useMutation({
    onSuccess: () => {
      void utils.admin.passes.ledger.invalidate({ galaxyId: id });
      void utils.admin.galaxies.inspect.invalidate({ galaxyId: id });
    },
  });

  const { xpMultiplier, name: galaxyName, pvpEnabled, ...counts } = inspect.data ?? { xpMultiplier: undefined, name: undefined, pvpEnabled: undefined };
  return (
    <>
      <h1>
        <a className="dim" style={{ cursor: "pointer" }} onClick={onBack}>galaxies</a> / {id}
      </h1>
      {inspect.error && <p className="error">{inspect.error.message}</p>}
      {/* Generation status + pass checklist — live-polls while generating,
          doubles as the pass history once active. */}
      <GenerationProgress galaxyId={id} />
      <div className="cards" style={{ marginTop: 12 }}>
        {inspect.data &&
          Object.entries(counts).map(([key, value]) => (
            <div className="card" key={key}>
              <div className="label">{key}</div>
              <div className="value">{value}</div>
            </div>
          ))}
      </div>

      <XpDial galaxyId={id} galaxyName={galaxyName ?? undefined} current={xpMultiplier} />

      <PvpSwitch galaxyId={id} galaxyName={galaxyName ?? undefined} current={pvpEnabled} />

      <DominionPanel galaxyId={id} />

      <h2>World Patches</h2>
      <form
        className="grid"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            patch.mutate({ galaxyId: id, pass, version, params: JSON.parse(params) });
          } catch {
            alert("params must be valid JSON");
          }
        }}
      >
        <div>
          <label>pass</label>
          <select value={pass} onChange={(e) => setPass(e.target.value)}>
            {(catalog.data ?? []).map((c) => (
              <option key={c.pass} value={c.pass}>{c.pass}</option>
            ))}
          </select>
        </div>
        <div>
          <label>version</label>
          <input value={version} onChange={(e) => setVersion(e.target.value)} />
        </div>
        <div className="full">
          <label>params (json)</label>
          <input value={params} onChange={(e) => setParams(e.target.value)} />
        </div>
        <div className="full" style={{ marginTop: 10 }}>
          <button type="submit" disabled={patch.isPending}>
            {patch.isPending ? "applying…" : "apply pass to LIVE galaxy"}
          </button>
          {patch.error && <p className="error">{patch.error.message}</p>}
          {patch.data && <p className="ok">applied: {JSON.stringify(patch.data.rowCounts)}</p>}
        </div>
      </form>

      <h2>Pass ledger</h2>
      <div className="mono-scroll">
        <table>
          <thead>
            <tr><th>pass</th><th>ver</th><th>seed</th><th>rows</th><th>by</th><th>at</th></tr>
          </thead>
          <tbody>
            {(ledger.data ?? []).map((row, i) => (
              <tr key={i}>
                <td>{row.pass}</td>
                <td>{row.version}</td>
                <td className="dim">{row.seed}</td>
                <td>{JSON.stringify(row.rowCounts)}</td>
                <td>{row.appliedBy}</td>
                <td className="dim">{new Date(row.appliedAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
