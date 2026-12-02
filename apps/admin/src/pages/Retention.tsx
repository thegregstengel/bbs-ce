/**
 * Retention & outcomes (#333) — where captains leak, whether the investment
 * systems get used at all, and what NPC contacts turn into. Read-only; every
 * number comes from admin.telemetry.* (repos/telemetryReports.ts has the
 * source of each). A galaxy is a season, so this is per-season by construction.
 */
import { useEffect, useState } from "react";
import { trpc } from "../trpc.js";

const DAY_WINDOWS = [7, 14, 30, 90] as const;

export function Retention() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");

  // Land on the live galaxy — that's the one the question is about.
  useEffect(() => {
    if (galaxyId || !galaxies.data?.length) return;
    const live = galaxies.data.find((g: NonNullable<typeof galaxies.data>[number]) => g.status === "active") ?? galaxies.data[0];
    if (live) setGalaxyId(live.id);
  }, [galaxies.data, galaxyId]);

  return (
    <>
      <h1>Retention &amp; outcomes</h1>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
        <select style={{ width: "auto" }} value={galaxyId} onChange={(e) => setGalaxyId(e.target.value)}>
          <option value="">— galaxy —</option>
          {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
            <option key={g.id} value={g.id}>{g.name} · {g.status}</option>
          ))}
        </select>
      </div>
      {galaxyId && (
        <>
          <Cohorts galaxyId={galaxyId} />
          <FirstSession galaxyId={galaxyId} />
          <Outcomes galaxyId={galaxyId} />
          <Encounters galaxyId={galaxyId} />
        </>
      )}
    </>
  );
}

function pct(n: number, of: number): string {
  return of > 0 ? `${Math.round((n / of) * 100)}%` : "—";
}

/** Join week × last-active week. A cell = captains whose LAST action fell that week. */
function Cohorts({ galaxyId }: { galaxyId: string }) {
  const q = trpc.admin.telemetry.retention.useQuery({ galaxyId });
  if (q.error) return <p className="error">{q.error.message}</p>;
  const d = q.data;
  if (!d) return <p className="dim">loading…</p>;
  return (
    <>
      <h2>Retention cohorts</h2>
      <p className="dim">
        Rows: the week a captain joined. Columns: the week of their <strong>last</strong> game action (any successful
        move, trade, fight… — a game_log row). The rightmost column is "still playing"; everything left of it is where
        that cohort stopped. Weeks start Monday (UTC). {d.totalPlayers} captains.
      </p>
      {d.cohorts.length === 0 ? (
        <p className="dim">Nobody has joined this galaxy.</p>
      ) : (
        <div className="mono-scroll">
          <table>
            <thead>
              <tr>
                <th>joined</th>
                <th>size</th>
                <th>never acted</th>
                {d.weeks.map((w: string) => <th key={w}>{w.slice(5)}</th>)}
              </tr>
            </thead>
            <tbody>
              {d.cohorts.map((c: (typeof d.cohorts)[number]) => (
                <tr key={c.joinWeek}>
                  <td>{c.joinWeek}</td>
                  <td>{c.size}</td>
                  <td className={c.neverActive ? "" : "dim"}>{c.neverActive} <span className="dim">{pct(c.neverActive, c.size)}</span></td>
                  {d.weeks.map((w: string) => {
                    if (w < c.joinWeek) return <td key={w} />;
                    const n = c.lastActive[w] ?? 0;
                    const share = c.size > 0 ? n / c.size : 0;
                    return (
                      <td key={w} title={`${n} of ${c.size} last seen week of ${w}`} style={{ background: n ? `rgba(90, 200, 250, ${0.1 + share * 0.6})` : undefined }}>
                        {n || <span className="dim">·</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** Display copy for the funnel's step keys — the ORDER is the server's (Object.keys of `steps`). */
const STEP_LABELS: Record<string, { label: string; hint: string }> = {
  joined: { label: "joined", hint: "seated in this galaxy" },
  acted: { label: "took an action", hint: "any game action besides the join itself" },
  firstTrade: { label: "first trade", hint: "a trade.buy or trade.sell" },
  firstSell: { label: "first sell", hint: "a trade.sell" },
  profitableSell: { label: "sold at a profit", hint: "a sale over its cost basis — counted from the first-hour release (#427) on" },
  reachedL2: { label: "reached L2", hint: "current level ≥ 2" },
  reachedL3: { label: "reached L3", hint: "current level ≥ 3" },
  returnedNextDay: { label: "came back another day", hint: "an action on a later UTC day than the join — of captains who joined before today" },
};

/** #427: join → first trade → profitable sell → L2 → L3 → returned, and where the L1–3 quitters stopped. */
function FirstSession({ galaxyId }: { galaxyId: string }) {
  const [since, setSince] = useState("");
  const q = trpc.admin.telemetry.firstSession.useQuery({ galaxyId, joinedSince: since || null });
  const d = q.data;
  return (
    <>
      <h2>First session funnel</h2>
      <p className="dim">
        Each step counts captains who <strong>ever</strong> did it, so the drop between rows is the leak. Actions are
        game_log rows (mutations — looking around doesn't count). Set a join date to measure a post-release cohort.
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
        <label className="dim">joined since</label>
        <input type="date" style={{ width: "auto" }} value={since} onChange={(e) => setSince(e.target.value)} />
        {since && <button className="ghost" onClick={() => setSince("")}>whole season</button>}
      </div>
      {q.error && <p className="error">{q.error.message}</p>}
      {!d ? (
        <p className="dim">loading…</p>
      ) : d.steps.joined === 0 ? (
        <p className="dim">Nobody in this cohort.</p>
      ) : (
        <>
          <table style={{ width: "auto" }}>
            <thead><tr><th>step</th><th>captains</th><th>of joined</th><th>of previous</th></tr></thead>
            <tbody>
              {(Object.keys(d.steps) as Array<keyof typeof d.steps>).map((key, i, keys) => {
                const n = d.steps[key];
                const of = key === "returnedNextDay" ? d.returnEligible : d.steps.joined;
                const prev = i > 0 ? d.steps[keys[i - 1]!] : n;
                return (
                  <tr key={key} title={STEP_LABELS[key]?.hint}>
                    <td>{STEP_LABELS[key]?.label ?? key}</td>
                    <td>{n}{key === "returnedNextDay" && <span className="dim"> / {d.returnEligible} eligible</span>}</td>
                    <td>{pct(n, of)}</td>
                    <td className="dim">{i === 0 || key === "returnedNextDay" ? "—" : pct(n, prev)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="dim">
            Median minutes from join: first trade {d.medianMinutes.firstTrade ?? "—"} · first sell {d.medianMinutes.firstSell ?? "—"}.
          </p>
          <h3>first-session quitters (L1–3, never back after their join day)</h3>
          <div className="cards">
            <div className="card"><div className="label">quitters</div><div className="value">{d.quitters.count}</div><div className="dim" style={{ fontSize: 11 }}>{pct(d.quitters.count, d.returnEligible)} of eligible</div></div>
            <div className="card"><div className="label">median actions</div><div className="value">{d.quitters.medianActions ?? "—"}</div></div>
            <div className="card"><div className="label">median session</div><div className="value">{d.quitters.medianSessionMinutes ?? "—"}</div><div className="dim" style={{ fontSize: 11 }}>minutes, first → last action</div></div>
          </div>
          {d.quitters.lastActions.length > 0 && (
            <table style={{ width: "auto" }}>
              <thead><tr><th>their last action</th><th>captains</th></tr></thead>
              <tbody>
                {d.quitters.lastActions.map((a: (typeof d.quitters.lastActions)[number]) => (
                  <tr key={String(a.action)}><td>{a.action ?? <span className="dim">never acted</span>}</td><td>{a.players}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}

function Outcomes({ galaxyId }: { galaxyId: string }) {
  const q = trpc.admin.telemetry.outcomes.useQuery({ galaxyId });
  if (q.error) return <p className="error">{q.error.message}</p>;
  const d = q.data;
  if (!d) return <p className="dim">loading…</p>;
  const card = (label: string, value: string | number, sub?: string) => (
    <div className="card">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="dim" style={{ fontSize: 11 }}>{sub}</div>}
    </div>
  );
  return (
    <>
      <h2>Investment outcomes</h2>
      <h3>planets</h3>
      <div className="cards">
        {card("claims", d.planets.claims, `${d.planets.claimers} captains`)}
        {card("owned now", d.planets.owned)}
        {card("nothing built", d.planets.noStructures, pct(d.planets.noStructures, d.planets.owned))}
        {card("built to L1", d.planets.builtL1, pct(d.planets.builtL1, d.planets.owned))}
        {card("built past L1", d.planets.builtPastL1, pct(d.planets.builtPastL1, d.planets.owned))}
        {card("starbases", d.planets.starbases)}
      </div>
      <p className="dim">"Built" = the planet's highest structure level. Claims count every claim ever made; the rest is the live map.</p>

      <h3>ports</h3>
      <div className="cards">
        {card("captured", d.ports.captures)}
        {card("held now", d.ports.heldNow)}
        {card("released", d.ports.released)}
        {card("razed", d.ports.razed)}
        {card("reverted: delinquent", d.ports.revertedDelinquent, `last ${d.ports.revertWindowDays}d only`)}
        {card("reverted: corp gone", d.ports.revertedCorpDissolved, `last ${d.ports.revertWindowDays}d only`)}
      </div>
      <p className="dim">Reverts come from the PortReverted feed event, which feed retention prunes — older reverts are not counted.</p>

      <h3>hull purchases by tier</h3>
      {d.hulls.length === 0 ? (
        <p className="dim">Nobody has bought a hull.</p>
      ) : (
        <table style={{ width: "auto" }}>
          <thead><tr><th>tier</th><th>purchases</th><th>captains</th></tr></thead>
          <tbody>
            {d.hulls.map((h: (typeof d.hulls)[number]) => (
              <tr key={String(h.tier)}>
                <td>{h.tier === null ? <span className="dim">unknown class</span> : `T${h.tier}`}</td>
                <td>{h.purchases}</td>
                <td>{h.buyers} <span className="dim">{pct(h.buyers, d.totalPlayers)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>are these systems used at all?</h3>
      <table>
        <thead><tr><th>system</th><th>captains ever</th><th>actions (calls · captains)</th><th>right now</th></tr></thead>
        <tbody>
          {d.usage.map((u: (typeof d.usage)[number]) => (
            <tr key={u.key}>
              <td>{u.label}</td>
              <td className={u.players === 0 ? "error" : ""}>{u.players} <span className="dim">{pct(u.players, d.totalPlayers)}</span></td>
              <td className="dim">
                {u.actions.map((a: (typeof u.actions)[number]) => `${a.action} ${a.calls} · ${a.players}`).join("   ")}
              </td>
              <td>{u.now ? <>{u.now.value} <span className="dim">{u.now.label}</span></> : <span className="dim">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="dim">Out of {d.totalPlayers} captains in this galaxy. Counts come from the game log (every successful player action).</p>
    </>
  );
}

function Encounters({ galaxyId }: { galaxyId: string }) {
  const [days, setDays] = useState<(typeof DAY_WINDOWS)[number]>(14);
  const [showPlayers, setShowPlayers] = useState(false);
  const q = trpc.admin.telemetry.encounters.useQuery({ galaxyId, days });
  const d = q.data;
  // Column order is the server's (the domain vocabulary) — no mirror here.
  const outcomes = d ? Object.keys((d.days[0] ?? d.players[0])?.counts ?? {}) : [];
  const rate = (r: { counts: Record<string, number>; moves: number }) =>
    r.moves > 0 ? ((r.counts.ambush ?? 0) + (r.counts.hail ?? 0)) / r.moves : null;
  const cells = (r: { counts: Record<string, number>; fled: number; moves: number }) => (
    <>
      {outcomes.map((o) => <td key={o} className={r.counts[o] ? "" : "dim"}>{r.counts[o] ?? 0}</td>)}
      <td className={r.fled ? "" : "dim"}>{r.fled}</td>
      <td>{r.moves}</td>
      <td>{rate(r) === null ? <span className="dim">—</span> : rate(r)!.toFixed(2)}</td>
    </>
  );
  const head = (
    <>
      {outcomes.map((o) => <th key={o}>{o}</th>)}
      <th title="hails nobody answered: walked away or let expire (derived)">fled*</th>
      <th title="nav.move + nav.warp actions">moves</th>
      <th title="(ambush + hail) / moves">per move</th>
    </>
  );
  return (
    <>
      <h2>NPC encounters</h2>
      <p className="dim">
        <strong>ambush</strong> and <strong>hail</strong> are contacts (every encounter is exactly one).
        The rest is what a hail turned into — counted once per hail. *<strong>fled</strong> = hails − answers: walking
        away writes nothing, so it is derived. Recorded since this telemetry shipped; earlier days are empty.
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
        <select style={{ width: "auto" }} value={days} onChange={(e) => setDays(Number(e.target.value) as typeof days)}>
          {DAY_WINDOWS.map((n) => <option key={n} value={n}>last {n} days</option>)}
        </select>
        <button className="ghost" onClick={() => setShowPlayers(!showPlayers)}>{showPlayers ? "per day" : "per captain"}</button>
      </div>
      {q.error && <p className="error">{q.error.message}</p>}
      {!d ? (
        <p className="dim">loading…</p>
      ) : d.days.length === 0 ? (
        <p className="dim">No encounters or moves in this window.</p>
      ) : !showPlayers ? (
        <div className="mono-scroll">
          <table>
            <thead><tr><th>day</th><th>captains hit</th>{head}</tr></thead>
            <tbody>
              {d.days.map((r: (typeof d.days)[number]) => (
                <tr key={r.day}><td>{r.day}</td><td>{r.players}</td>{cells(r)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mono-scroll">
          {d.truncated && <p className="dim">Showing the first {d.players.length} rows — narrow the window for the rest.</p>}
          <table>
            <thead><tr><th>day</th><th>captain</th>{head}</tr></thead>
            <tbody>
              {d.players.map((r: (typeof d.players)[number]) => (
                <tr key={`${r.day}|${r.playerId}`}><td>{r.day}</td><td>{r.handle ?? <span className="dim">{r.playerId.slice(0, 8)}</span>}</td>{cells(r)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
