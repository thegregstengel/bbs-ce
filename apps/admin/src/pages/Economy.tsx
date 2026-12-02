/**
 * Economy ledger (#332) — credits MINTED (faucets) vs DESTROYED (sinks) per
 * UTC day for one galaxy. Transfers between players/corps never appear: the
 * ledger measures the money supply, which is what every tuning lever (levy,
 * export, provisions, sinks) moves. Read-only — every console role sees it.
 */
import { useEffect, useState } from "react";
import { trpc } from "../trpc.js";

const fmt = (n: number) => n.toLocaleString();
const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : fmt(n));

type Day = { day: string; faucets: number; sinks: number; net: number };

/** Paired daily bars, oldest → newest: faucets up in good, sinks in bad. */
function FlowChart({ days }: { days: Day[] }) {
  const series = [...days].reverse();
  const w = Math.max(240, series.length * 18);
  const h = 90;
  const max = Math.max(1, ...series.flatMap((d) => [d.faucets, d.sinks]));
  const slot = w / Math.max(1, series.length);
  const bar = Math.max(2, slot / 2 - 2);
  return (
    <svg width={w} height={h + 14} viewBox={`0 0 ${w} ${h + 14}`} style={{ display: "block", margin: "8px 0 16px" }}>
      {series.map((d, i) => {
        const x = i * slot + 1;
        const fh = (d.faucets / max) * h;
        const sh = (d.sinks / max) * h;
        return (
          <g key={d.day}>
            <title>{`${d.day}: minted ${fmt(d.faucets)}, destroyed ${fmt(d.sinks)}, net ${signed(d.net)}`}</title>
            <rect x={x} y={h - fh} width={bar} height={fh} fill="var(--good)" />
            <rect x={x + bar + 1} y={h - sh} width={bar} height={sh} fill="var(--bad)" />
          </g>
        );
      })}
      <line x1={0} y1={h + 0.5} x2={w} y2={h + 0.5} stroke="var(--border)" />
      {series.length > 0 && (
        <>
          <text x={0} y={h + 12} fill="var(--dim)" fontSize={10}>{series[0]!.day}</text>
          <text x={w} y={h + 12} fill="var(--dim)" fontSize={10} textAnchor="end">{series[series.length - 1]!.day}</text>
        </>
      )}
    </svg>
  );
}

export function Economy() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");
  const [days, setDays] = useState(14);
  const options = galaxies.data ?? [];

  // Default to the first active galaxy once the list lands.
  useEffect(() => {
    if (!galaxyId && options.length > 0) {
      setGalaxyId((options.find((g) => g.status === "active") ?? options[0]!).id);
    }
  }, [galaxyId, options]);

  const ledger = trpc.admin.economy.ledger.useQuery({ galaxyId, days }, { enabled: !!galaxyId });
  const pool = trpc.admin.economy.bankPool.useQuery({ galaxyId }, { enabled: !!galaxyId });
  const labelOf = new Map((ledger.data?.categories ?? []).map((c) => [c.category, c.label]));
  const name = (category: string | undefined) => (category ? (labelOf.get(category) ?? category) : "—");
  const faucets = (ledger.data?.categories ?? []).filter((c) => c.kind === "faucet");
  const sinks = (ledger.data?.categories ?? []).filter((c) => c.kind === "sink");

  return (
    <>
      <h1>Economy ledger</h1>
      <p className="dim">
        Credits <strong>minted</strong> by the game (faucets) vs <strong>destroyed</strong> (sinks), per UTC day.
        Transfers between captains and corps (bank, PvP loot, vaults, bounty escrow, trading-post tills) are not
        flows and never appear.
      </p>
      {galaxies.error && <p className="error">{galaxies.error.message}</p>}
      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <select value={galaxyId} onChange={(e) => setGalaxyId(e.target.value)}>
          {options.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name} ({g.status})
            </option>
          ))}
        </select>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={14}>last 14 days</option>
          <option value={30}>last 30 days</option>
          <option value={90}>last 90 days</option>
        </select>
      </div>
      {ledger.error && <p className="error">{ledger.error.message}</p>}
      {ledger.data && (
        <>
          <div className="cards">
            <div className="card">
              <div className="label">Minted</div>
              <div className="value" style={{ color: "var(--good)" }}>{fmt(ledger.data.totals.faucets)}</div>
            </div>
            <div className="card">
              <div className="label">Destroyed</div>
              <div className="value" style={{ color: "var(--bad)" }}>{fmt(ledger.data.totals.sinks)}</div>
            </div>
            <div className="card">
              <div className="label">Net ({ledger.data.from} → {ledger.data.to})</div>
              <div className="value">{signed(ledger.data.totals.net)}</div>
            </div>
          </div>

          {pool.data && (
            <>
              <h2>Bond pool</h2>
              <p className="dim">
                Bank bonds (#382) pay yield only from this pool, fed by a slice of existing sinks (recorded in full
                above) plus early-redemption fees — the bank never mints. Bond yield shows above as the{" "}
                <em>Bond yield</em> faucet row; principal moving in and out of bonds is a transfer.
              </p>
              <div className="cards">
                <div className="card">
                  <div className="label">Pool balance</div>
                  <div className="value">{fmt(pool.data.balance)}</div>
                </div>
                <div className="card">
                  <div className="label">Fed in / paid out / burned</div>
                  <div className="value" style={{ fontSize: "1rem" }}>
                    {fmt(pool.data.totalIn)} / {fmt(pool.data.totalPaid)} / {fmt(pool.data.totalBurned)}
                  </div>
                </div>
                <div className="card">
                  <div className="label">Outstanding bonds</div>
                  <div className="value">
                    {fmt(pool.data.outstandingBonds)}{" "}
                    <span className="dim" style={{ fontSize: "0.8rem" }}>({fmt(pool.data.holders)} captains)</span>
                  </div>
                </div>
                <div className="card">
                  <div className="label">Locked principal</div>
                  <div className="value">{fmt(pool.data.outstandingPrincipal)}</div>
                </div>
                <div className="card">
                  <div className="label">Max yield owed (Σ caps)</div>
                  <div
                    className="value"
                    style={{ color: pool.data.outstandingYieldCap > pool.data.balance ? "var(--bad)" : "var(--good)" }}
                    title="If this exceeds the pool balance, maturing bonds are paid pro-rata"
                  >
                    {fmt(pool.data.outstandingYieldCap)}
                  </div>
                </div>
              </div>
            </>
          )}
          {pool.error && <p className="error">{pool.error.message}</p>}

          {ledger.data.days.length === 0 ? (
            <p className="dim">No credit flows recorded in this window.</p>
          ) : (
            <>
              <h2>Daily</h2>
              <FlowChart days={ledger.data.days} />
              <table>
                <thead>
                  <tr><th>day (UTC)</th><th>minted</th><th>destroyed</th><th>net</th><th>top faucet</th><th>top sink</th></tr>
                </thead>
                <tbody>
                  {ledger.data.days.map((d) => (
                    <tr key={d.day}>
                      <td>{d.day}</td>
                      <td style={{ color: "var(--good)" }}>{fmt(d.faucets)}</td>
                      <td style={{ color: "var(--bad)" }}>{fmt(d.sinks)}</td>
                      <td>{signed(d.net)}</td>
                      <td className="dim">{d.topFaucet ? `${name(d.topFaucet.category)} · ${fmt(d.topFaucet.amount)}` : "—"}</td>
                      <td className="dim">{d.topSink ? `${name(d.topSink.category)} · ${fmt(d.topSink.amount)}` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                {([["Faucets", faucets, "var(--good)"], ["Sinks", sinks, "var(--bad)"]] as const).map(([title, rows, color]) => (
                  <div key={title} style={{ flex: "1 1 420px" }}>
                    <h2>{title} by category</h2>
                    <table>
                      <thead>
                        <tr><th>category</th><th>credits</th><th>share</th><th>writes</th></tr>
                      </thead>
                      <tbody>
                        {rows.map((c) => {
                          const total = title === "Faucets" ? ledger.data!.totals.faucets : ledger.data!.totals.sinks;
                          return (
                            <tr key={c.category}>
                              <td title={c.category}>{c.label}</td>
                              <td style={{ color }}>{fmt(c.amount)}</td>
                              <td className="dim">{total > 0 ? `${((c.amount / total) * 100).toFixed(1)}%` : "—"}</td>
                              <td className="dim">{fmt(c.entries)}</td>
                            </tr>
                          );
                        })}
                        {rows.length === 0 && (
                          <tr><td colSpan={4} className="dim">none</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
