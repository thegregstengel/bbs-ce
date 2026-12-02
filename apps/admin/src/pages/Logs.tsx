/**
 * Game logs — the append-only record of every player action, filterable by
 * any dimension (player, target entity, sector, action). Deep-linked from
 * the Sectors and Players pages ("log" buttons); Stats shows per-action
 * counts — the same aggregation end-of-season stats will build on.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

export type LogFilter = {
  galaxyId?: string;
  playerId?: string;
  targetKind?: string;
  targetId?: string;
  sectorNumber?: number;
};

export function Logs({ initialFilter }: { initialFilter?: LogFilter | undefined }) {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState(initialFilter?.galaxyId ?? "");
  const [playerId, setPlayerId] = useState(initialFilter?.playerId ?? "");
  const [handleQuery, setHandleQuery] = useState("");
  const [playerHandle, setPlayerHandle] = useState("");
  const [targetKind, setTargetKind] = useState(initialFilter?.targetKind ?? "");
  const [targetId, setTargetId] = useState(initialFilter?.targetId ?? "");
  const [sector, setSector] = useState(initialFilter?.sectorNumber !== undefined ? String(initialFilter.sectorNumber) : "");
  const [actionPrefix, setActionPrefix] = useState("");
  const [clientPrefix, setClientPrefix] = useState("");
  const [beforeId, setBeforeId] = useState<number | undefined>(undefined);
  const [showStats, setShowStats] = useState(false);

  const handleSearch = trpc.admin.players.find.useQuery({ query: handleQuery }, { enabled: handleQuery.trim().length >= 2 });

  const filters = {
    ...(galaxyId ? { galaxyId } : {}),
    ...(playerId ? { playerId } : {}),
    ...(targetKind ? { targetKind } : {}),
    ...(targetId ? { targetId } : {}),
    ...(sector.trim() && Number.isInteger(Number(sector)) ? { sectorNumber: Number(sector) } : {}),
    ...(actionPrefix.trim() ? { actionPrefix: actionPrefix.trim() } : {}),
    ...(clientPrefix.trim() ? { clientPrefix: clientPrefix.trim() } : {}),
    ...(beforeId ? { beforeId } : {}),
    limit: 100,
  };
  const logs = trpc.admin.logs.query.useQuery(filters);
  const stats = trpc.admin.logs.stats.useQuery(
    { galaxyId, ...(playerId ? { playerId } : {}) },
    { enabled: showStats && !!galaxyId }
  );

  type Row = NonNullable<typeof logs.data>[number];
  const rows: Row[] = logs.data ?? [];
  const resetPage = () => setBeforeId(undefined);

  return (
    <>
      <h1>Game Logs</h1>
      <p className="dim">
        Every player action, as it committed. Filter by captain, by the thing acted on (port / planet / corp / …), by sector, or by action.
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
        <select value={galaxyId} onChange={(e) => { setGalaxyId(e.target.value); resetPage(); }}>
          <option value="">all galaxies</option>
          {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
            <option key={g.id} value={g.id}>{g.name} ({g.id})</option>
          ))}
        </select>
        <select value={targetKind} onChange={(e) => { setTargetKind(e.target.value); resetPage(); }}>
          <option value="">any target kind</option>
          {["port", "planet", "npc", "corp", "ship", "player", "sector", "season", "wormhole", "corp-message"].map((k) => (
            <option key={k} value={k}>{k}</option>
          ))}
        </select>
        <input style={{ width: 260 }} placeholder="target id" value={targetId} onChange={(e) => { setTargetId(e.target.value); resetPage(); }} />
        <input style={{ width: 80 }} placeholder="sector" value={sector} onChange={(e) => { setSector(e.target.value); resetPage(); }} />
        <input style={{ width: 140 }} placeholder="action prefix (trade.)" value={actionPrefix} onChange={(e) => { setActionPrefix(e.target.value); resetPage(); }} />
        <input
          style={{ width: 170 }}
          placeholder="client prefix (undeclared:)"
          title="Which build sent it (#497): android/2.11.0/<sha>, web/…, undeclared:android-okhttp (pre-2.11 app), undeclared:browser (pre-2.11 web), malformed:…, or …~ua:<family> when the declared platform disagrees with the user-agent"
          value={clientPrefix}
          onChange={(e) => { setClientPrefix(e.target.value); resetPage(); }}
        />
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
        {!playerId && (
          <>
            <input style={{ width: 180 }} placeholder="find captain (2+ chars)" value={handleQuery} onChange={(e) => setHandleQuery(e.target.value)} />
            {(handleSearch.data ?? []).slice(0, 5).map((p: NonNullable<typeof handleSearch.data>[number]) => (
              <button
                key={p.id}
                className="ghost"
                onClick={() => { setPlayerId(p.id); setPlayerHandle(p.handle); setHandleQuery(""); resetPage(); }}
              >
                {p.handle} <span className="dim">({p.galaxyId})</span>
              </button>
            ))}
          </>
        )}
        {playerId && (
          <span>
            👤 <strong>{playerHandle || playerId.slice(0, 8)}</strong>{" "}
            <button className="ghost" onClick={() => { setPlayerId(""); setPlayerHandle(""); resetPage(); }}>clear</button>
          </span>
        )}
        <div className="spacer" />
        <button className="ghost" disabled={!galaxyId} onClick={() => setShowStats(!showStats)}>
          {showStats ? "hide stats" : "action stats"}
        </button>
      </div>

      {showStats && galaxyId && (
        <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
          <strong>Action counts</strong> <span className="dim">— {playerId ? "this captain" : "whole galaxy"} (end-game stats build on these)</span>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 8 }}>
            {(stats.data ?? []).map((s: NonNullable<typeof stats.data>[number]) => (
              <span key={s.action}>{s.action} <strong>{s.count.toLocaleString()}</strong></span>
            ))}
            {stats.data?.length === 0 && <span className="dim">no logged actions yet</span>}
          </div>
        </div>
      )}

      {logs.error && <p className="error">{logs.error.message}</p>}
      {rows.length === 0 && !logs.isLoading && <p className="dim">Nothing logged for these filters yet. (Logging captures actions from deploy #94 onward — history before that was never recorded.)</p>}
      <table>
        <thead>
          <tr><th>when</th><th>captain</th><th>action</th><th>target</th><th>sector</th><th>client</th><th>details</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="dim">{new Date(r.at).toLocaleString()}</td>
              <td>{r.handle ?? r.userId.slice(0, 8)}</td>
              <td>{r.action}</td>
              <td className="dim">{r.targetKind ? `${r.targetKind} ${String(r.targetId).slice(0, 12)}…` : ""}</td>
              <td className="dim">{r.sectorNumber ?? ""}</td>
              <td
                className={r.client && !r.client.startsWith("undeclared:") && !r.client.includes("~ua:") && !r.client.startsWith("malformed:") ? "dim" : undefined}
                style={{ whiteSpace: "nowrap", fontFamily: "monospace", fontSize: 12 }}
                title={r.client ?? "logged before client attribution (#497)"}
              >
                {r.client ?? "—"}
              </td>
              <td className="dim" style={{ maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {JSON.stringify(r.details)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 100 && (
        <button style={{ marginTop: 8 }} onClick={() => setBeforeId(rows[rows.length - 1]!.id)}>
          older →
        </button>
      )}
      {beforeId && (
        <button className="ghost" style={{ marginTop: 8, marginLeft: 8 }} onClick={resetPage}>
          ⇤ newest
        </button>
      )}
    </>
  );
}
