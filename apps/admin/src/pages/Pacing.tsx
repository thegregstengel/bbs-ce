/**
 * Season pacing (#331) — the tuning readout over `xp_daily`. Every per-player
 * number in the economy plan is an estimate until this page says otherwise:
 * median/p90 XP per day by source, how much of it is trade, and when each
 * captain reaches the top of THIS galaxy's pinned ladder at their current
 * pace. The population is tiny, so the raw rows sit under the percentiles —
 * one outlier moves a p90 of 19 captains, and you should be able to see who.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

const n = (v: number | null | undefined) => (v === null || v === undefined ? "—" : v.toLocaleString());
const WINDOWS = [7, 14, 30] as const;

export function Pacing() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");
  const [windowDays, setWindowDays] = useState<(typeof WINDOWS)[number]>(7);
  const pacing = trpc.admin.pacing.useQuery({ galaxyId: galaxyId || undefined, windowDays });
  const d = pacing.data;
  const maxLabel = d ? `L${d.curve.maxLevel}` : "max";

  return (
    <>
      <h1>Pacing</h1>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
        <select style={{ width: "auto" }} value={galaxyId} onChange={(e) => setGalaxyId(e.target.value)}>
          <option value="">— newest active galaxy —</option>
          {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
            <option key={g.id} value={g.id}>{g.name} · {g.status}</option>
          ))}
        </select>
        <select style={{ width: "auto" }} value={windowDays} onChange={(e) => setWindowDays(Number(e.target.value) as typeof windowDays)}>
          {WINDOWS.map((w) => <option key={w} value={w}>last {w} days</option>)}
        </select>
        <button className="ghost" onClick={() => void pacing.refetch()}>refresh</button>
      </div>
      {pacing.error && <p className="error">{pacing.error.message}</p>}
      {pacing.isLoading && <p className="dim">loading…</p>}
      {pacing.data === null && <p className="dim">No active galaxy.</p>}
      {d && (
        <>
          <p className="dim">
            {d.galaxy.name} · completed UTC days {d.windowStart} → {d.windowEnd} (today is partial and excluded) · a
            captain who joined mid-window is measured over their own days.
          </p>
          <div className="cards" style={{ marginBottom: 12 }}>
            <div className="card"><div className="label">captains measured</div><div className="value">{d.measured}</div></div>
            <div className="card"><div className="label">window xp</div><div className="value">{n(d.windowXp)}</div></div>
            <div className="card">
              <div className="label">share from trade</div>
              <div className="value">{d.tradeShare === null ? "—" : `${Math.round(d.tradeShare * 100)}%`}</div>
            </div>
            <div className="card">
              <div className="label">ladder</div>
              <div className="value">{maxLabel}</div>
              <div className="dim">divisor {d.curve.divisor} · {n(d.curve.targetXp)} xp</div>
            </div>
            <div className="card">
              <div className="label">season ends</div>
              <div className="value" style={{ fontSize: 16 }}>{d.seasonEndAt ? new Date(d.seasonEndAt).toLocaleDateString() : "no end set"}</div>
              <div className="dim">{d.seasonDaysLeft === null ? "" : `${d.seasonDaysLeft} days left`}</div>
            </div>
          </div>

          <h2>XP per day by source</h2>
          <table>
            <thead>
              <tr><th>source</th><th>median</th><th>p90</th></tr>
            </thead>
            <tbody>
              {d.sources.map((s: (typeof d.sources)[number]) => (
                <tr key={s.source}>
                  <td>{s.source === "total" ? <strong>total</strong> : s.source}</td>
                  <td>{n(s.median)}</td>
                  <td>{n(s.p90)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Archetypes</h2>
          <p className="dim">
            {d.archetypeBasis === "actions"
              ? "Terciles by turn-spending actions per day (game_log count of moves, warps, trades, fights… — a proxy for turns: a warp counts as one action whatever it cost)."
              : "No turn-spending actions logged in this window — terciles fall back to XP per day."}
          </p>
          <table>
            <thead>
              <tr><th>archetype</th><th>captains</th><th>median actions/day</th><th>median xp/day</th><th>projected {maxLabel}</th><th>fresh L1 → {maxLabel}</th></tr>
            </thead>
            <tbody>
              {d.archetypes.map((a: (typeof d.archetypes)[number]) => (
                <tr key={a.name}>
                  <td>{a.name}</td>
                  <td title={a.handles.join(", ")}>{a.count}</td>
                  <td>{n(a.medianActionsPerDay)}</td>
                  <td>{n(a.medianXpPerDay)}</td>
                  <td>{a.projectedMaxDate ?? "—"}</td>
                  <td>{a.fullLadderDays === null ? "—" : `${n(a.fullLadderDays)} days`}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Captains ({d.players.length})</h2>
          {d.players.length === 0 && <p className="dim">Nobody measured in this window.</p>}
          {d.players.length > 0 && (
            <div className="mono-scroll">
              <table>
                <thead>
                  <tr>
                    <th>handle</th><th>level</th><th>xp/day</th><th>top source</th><th>actions/day</th><th>archetype</th>
                    <th>projected {maxLabel}</th><th>days</th>
                  </tr>
                </thead>
                <tbody>
                  {d.players.map((p: (typeof d.players)[number]) => (
                    <tr key={p.playerId}>
                      <td>
                        {p.handle}
                        {p.left && <span className="dim"> · left</span>}
                        {p.activeDays < d.windowDays && <span className="dim"> · {p.activeDays}d</span>}
                      </td>
                      <td>{p.level}</td>
                      <td title={Object.entries(p.bySource).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(" · ")}>
                        {n(p.xpPerDay)}
                      </td>
                      <td className="dim">{p.topSource ?? "—"}</td>
                      <td>{n(p.actionsPerDay)}</td>
                      <td className="dim">{p.archetype}</td>
                      <td style={p.beyondSeasonEnd ? { color: "var(--warn)" } : undefined}>
                        {p.reachedMax ? "reached" : p.projectedMaxDate ?? "never at this pace"}
                      </td>
                      <td className="dim">{p.daysToMax === null ? "—" : n(p.daysToMax)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="dim">Hover xp/day for the per-source split. Amber dates land after the season ends.</p>
        </>
      )}
    </>
  );
}
