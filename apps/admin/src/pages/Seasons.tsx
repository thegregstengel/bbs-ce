/**
 * Season lifecycle — create through the generator (with a live pass-by-pass
 * progress panel + stuck-generation resume), planned duration (the worker
 * auto-ends past endAt), end with name-typed confirm, and the NUKE (total
 * removal, not archive).
 */
import { useState } from "react";
import { trpc } from "../trpc.js";
import { GenerationProgress } from "../components/GenerationProgress.js";

/** ISO → the local-time value a <input type="datetime-local"> wants. */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The shape season.rulesetPreview returns (structural — the query result is passed straight in). */
interface RulesetPreviewData {
  ladder: {
    divisor: number;
    referenceXpPerDay: number;
    maxLevel: number;
    durationDays: number;
    projectedCapDay: number;
    ladder: {
      source: "measured" | "fallback" | "override";
      capTargetFraction: number;
      sourceGalaxyId: string | null;
      measuredPlayers: number;
      medianXpPerTurn: number | null;
      turnsPerDay: number | null;
      tradeXpShare: number | null;
    };
  };
  tradeXpMode: "volume" | "profit";
  gates: Array<{ contentKind: string; contentKey: string; minLevel: number }>;
  chatMinLevel: number | null;
  layMinesMinLevel: number | null;
  epicScaling: { seasonFactor: number; populationReference: number; populationFloor: number };
}

/**
 * W4 next-season ruleset — what this create WILL pin (#384/#385/#387/#388):
 * the ladder from the previous season's measured pace, shown before the
 * button is pressed so the divisor and the projected L100 day are a choice.
 */
function RulesetPreview({ data, error }: { data: RulesetPreviewData | undefined; error: string | null }) {
  if (error) return <p className="error full">ruleset preview: {error}</p>;
  if (!data) return <p className="dim full">computing the next-season ladder…</p>;
  const l = data.ladder;
  const sourceLine =
    l.ladder.source === "measured"
      ? `measured on ${l.ladder.sourceGalaxyId} — ${l.ladder.measuredPlayers} captains, median ${l.ladder.medianXpPerTurn?.toFixed(2)} XP/turn × ${l.ladder.turnsPerDay?.toFixed(0)} turns/day (cap 1,000)${l.ladder.tradeXpShare !== null ? `; ${Math.round(l.ladder.tradeXpShare * 100)}% of it was trade XP under the source's rule — profit-mode trading pays less, so the real pace may run slower: override if so` : ""}`
      : l.ladder.source === "override"
        ? "operator override"
        : `no usable measurement${l.ladder.sourceGalaxyId ? ` (${l.ladder.sourceGalaxyId}: ${l.ladder.measuredPlayers} captains)` : ""} — shipped reference`;
  const target = Math.round(l.durationDays * l.ladder.capTargetFraction);
  const late = l.projectedCapDay > l.durationDays;
  return (
    <div className="full card" style={{ marginTop: 10 }}>
      <h3 style={{ marginTop: 0 }}>Next-season ruleset (pinned at create)</h3>
      <table>
        <tbody>
          <tr>
            <td>ladder divisor</td>
            <td>
              <strong>{l.divisor}</strong> <span className="dim">({sourceLine})</span>
            </td>
          </tr>
          <tr>
            <td>reference pace</td>
            <td>{l.referenceXpPerDay.toLocaleString()} XP/day</td>
          </tr>
          <tr>
            <td>projected L{l.maxLevel} (median captain)</td>
            <td className={late ? "error" : ""}>
              day {l.projectedCapDay} of {l.durationDays} <span className="dim">(target ≈ day {target}, {Math.round(l.ladder.capTargetFraction * 100)}%)</span>
            </td>
          </tr>
          <tr>
            <td>trade XP</td>
            <td>{data.tradeXpMode === "profit" ? "realised profit ÷ 250, sell leg only" : "volume ÷ 500, both legs"}</td>
          </tr>
          <tr>
            <td>gates</td>
            <td>
              chat L{data.chatMinLevel} · minelaying L{data.layMinesMinLevel} · mercenaries{" "}
              {data.gates.filter((g) => g.contentKind === "mercenary").map((g) => `L${g.minLevel}`).join("/")} · tech hub L
              {Math.min(...data.gates.filter((g) => g.contentKind === "tech_module").map((g) => g.minLevel))}–
              {Math.max(...data.gates.filter((g) => g.contentKind === "tech_module").map((g) => g.minLevel))}
            </td>
          </tr>
          <tr>
            <td>epic scaling</td>
            <td>
              non-PvP counts ×{data.epicScaling.seasonFactor.toFixed(2)} (season length) · PvP counts × active captains ÷{" "}
              {data.epicScaling.populationReference} (floor {data.epicScaling.populationFloor}, max 1)
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export function Seasons() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const utils = trpc.useUtils();

  const [form, setForm] = useState({ id: "", name: "", seed: "", sectorCount: 500, maxPlayers: 100, durationDays: 84, pvpEnabled: true });
  const [watching, setWatching] = useState<string | null>(null);
  // #388: blank = the divisor measured from the previous season; a number overrides it.
  const [divisorOverride, setDivisorOverride] = useState("");
  const overrideValue = divisorOverride.trim() === "" ? undefined : Number(divisorOverride);
  const overrideValid = overrideValue === undefined || (Number.isFinite(overrideValue) && overrideValue > 0);
  const preview = trpc.season.rulesetPreview.useQuery(
    {
      ...(form.id ? { id: form.id } : {}),
      ...(form.durationDays > 0 ? { durationDays: form.durationDays } : {}),
      ...(overrideValue !== undefined && overrideValid ? { ladderDivisor: overrideValue } : {}),
    },
    { refetchOnWindowFocus: false }
  );
  const create = trpc.season.create.useMutation({
    onSuccess: () => void utils.admin.galaxies.list.invalidate(),
  });

  const [endTarget, setEndTarget] = useState("");
  const [confirmName, setConfirmName] = useState("");
  const end = trpc.season.end.useMutation({
    onSuccess: () => {
      void utils.admin.galaxies.list.invalidate();
      setEndTarget("");
      setConfirmName("");
    },
  });

  const [endAtTarget, setEndAtTarget] = useState("");
  const [endAtValue, setEndAtValue] = useState("");
  const setEndAt = trpc.admin.seasons.setEndAt.useMutation({
    onSuccess: () => void utils.admin.galaxies.list.invalidate(),
  });

  // Pre-flight for the irreversible one: blast radius before the confirm.
  // The select below is keyed by GALAXY id (which is also the season slug for
  // seasons the wizard created); dryRunEnd resolves either.
  const dryRun = trpc.admin.seasons.dryRunEnd.useQuery(
    { galaxyId: endTarget },
    { enabled: !!endTarget, refetchOnWindowFocus: false }
  );

  const [tickGalaxy, setTickGalaxy] = useState("");
  const [tickDaily, setTickDaily] = useState(false);
  const runTick = trpc.admin.ops.runTick.useMutation();

  const [nukeTarget, setNukeTarget] = useState("");
  const [nukeConfirm, setNukeConfirm] = useState("");
  const nuke = trpc.admin.worlds.nuke.useMutation({
    onSuccess: () => {
      void utils.admin.galaxies.list.invalidate();
      setNukeTarget("");
      setNukeConfirm("");
    },
  });

  const rows = galaxies.data ?? [];
  const activeSeasons = rows.filter((g) => g.seasonStatus === "active");
  const nukeGalaxy = rows.find((g) => g.id === nukeTarget);
  const endAtSeason = activeSeasons.find((g) => g.seasonId === endAtTarget);

  return (
    <>
      <h1>Seasons</h1>

      <h2>Create (runs the full generator)</h2>
      <form
        className="grid"
        onSubmit={(e) => {
          e.preventDefault();
          setWatching(form.id);
          create.mutate({
            ...form,
            ...(form.durationDays > 0 ? { durationDays: form.durationDays } : {}),
            ...(overrideValue !== undefined && overrideValid ? { ladderDivisor: overrideValue } : {}),
          });
        }}
      >
        <div>
          <label>id (slug — lowercase letters, digits, dashes)</label>
          <input
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })}
            placeholder="season-2"
          />
        </div>
        <div>
          <label>name</label>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </div>
        <div>
          <label>seed (same seed ⇒ same galaxy)</label>
          <input value={form.seed} onChange={(e) => setForm({ ...form, seed: e.target.value })} placeholder="required" />
        </div>
        <div>
          <label>sectors</label>
          <input
            type="number"
            value={form.sectorCount}
            onChange={(e) => setForm({ ...form, sectorCount: Number(e.target.value) })}
          />
        </div>
        <div>
          <label>max players</label>
          <input
            type="number"
            value={form.maxPlayers}
            onChange={(e) => setForm({ ...form, maxPlayers: Number(e.target.value) })}
          />
        </div>
        <div>
          <label>duration (days — 0 = open-ended; worker auto-ends w/ full ceremony)</label>
          <input
            type="number"
            value={form.durationDays}
            onChange={(e) => setForm({ ...form, durationDays: Number(e.target.value) })}
          />
        </div>
        <div>
          <label>ladder divisor override (blank = measured)</label>
          <input
            value={divisorOverride}
            onChange={(e) => setDivisorOverride(e.target.value)}
            placeholder={preview.data && preview.data.ladder.ladder.source !== "override" ? String(preview.data.ladder.divisor) : "measured"}
          />
          {!overrideValid && <p className="error">must be a positive number</p>}
        </div>
        <div>
          <label>
            <input type="checkbox" checked={form.pvpEnabled} onChange={(e) => setForm({ ...form, pvpEnabled: e.target.checked })} /> PvP
            enabled (changeable later on the galaxy page)
          </label>
        </div>
        <RulesetPreview data={preview.data} error={preview.error?.message ?? null} />
        <div className="full" style={{ marginTop: 10 }}>
          <button type="submit" disabled={create.isPending || !overrideValid}>
            {create.isPending ? "generating…" : "generate + open season"}
          </button>
          {create.error && <p className="error">{create.error.message} {watching ? "— check the progress panel below; resume if it stalls." : ""}</p>}
          {create.data && (
            <p className="ok">
              {create.data.deferred
                ? `queued — the worker builds ${create.data.seasonId} in the background (big galaxy); watch below. The season opens itself when done.`
                : `season ${create.data.seasonId} is live`}
            </p>
          )}
        </div>
      </form>
      {watching && <GenerationProgress galaxyId={watching} />}

      <h2>End date</h2>
      <p className="dim">
        The planned auto-end — the worker runs the full ceremony when it passes. Push it out to extend a season,
        pull it in to shorten one. Open-ended seasons (no date) can be given one here.
      </p>
      <div style={{ maxWidth: 480 }}>
        <label>season</label>
        <select
          value={endAtTarget}
          onChange={(e) => {
            setEndAtTarget(e.target.value);
            const g = activeSeasons.find((s) => s.seasonId === e.target.value);
            setEndAtValue(toLocalInput(g?.seasonEndAt ?? null));
            setEndAt.reset();
          }}
        >
          <option value="">choose…</option>
          {activeSeasons.map((g) => (
            <option key={g.id} value={g.seasonId ?? g.id}>{g.seasonId ?? g.id}</option>
          ))}
        </select>
        {endAtSeason && (
          <>
            <p>
              current end: {endAtSeason.seasonEndAt
                ? new Date(endAtSeason.seasonEndAt).toLocaleString()
                : "open-ended (no auto-end)"}
            </p>
            <label>new end date (local time)</label>
            <input type="datetime-local" value={endAtValue} onChange={(e) => setEndAtValue(e.target.value)} />
            <div style={{ marginTop: 10 }}>
              <button
                disabled={!endAtValue || setEndAt.isPending}
                onClick={() => setEndAt.mutate({ seasonId: endAtTarget, endAt: new Date(endAtValue).toISOString() })}
              >
                {setEndAt.isPending ? "saving…" : "save end date"}
              </button>
            </div>
          </>
        )}
        {setEndAt.error && <p className="error">{setEndAt.error.message}</p>}
        {setEndAt.data && <p className="ok">end date set — season now ends {new Date(setEndAt.data.endAt).toLocaleString()}</p>}
      </div>

      <h2>End a season</h2>
      <p className="dim">Destructive: settles corp banks, computes standings + the faction war, archives the galaxy. Seasons with a duration end THEMSELVES at their planned date.</p>
      <div style={{ maxWidth: 480 }}>
        <label>season</label>
        <select value={endTarget} onChange={(e) => setEndTarget(e.target.value)}>
          <option value="">choose…</option>
          {activeSeasons.map((g) => (
            <option key={g.id} value={g.id}>{g.id}</option>
          ))}
        </select>
        {endTarget && (
          <>
            {dryRun.error && <p className="error">{dryRun.error.message}</p>}
            {dryRun.isLoading && <p className="dim">running pre-flight…</p>}
            {dryRun.data && (
              <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, margin: "10px 0" }}>
                <strong>Pre-flight — {dryRun.data.seasonName}</strong>
                <ul style={{ margin: "8px 0" }}>
                  {dryRun.data.checks.map((c: NonNullable<typeof dryRun.data>["checks"][number]) => (
                    <li key={c.name} className={c.status === "fail" ? "error" : c.status === "warn" ? "" : "ok"}>
                      {c.status === "fail" ? "✖" : c.status === "warn" ? "⚠" : "✓"} <strong>{c.name}</strong>: {c.detail}
                    </li>
                  ))}
                </ul>
                <p className="dim" style={{ margin: 0 }}>
                  {dryRun.data.impact.activePlayers} captain(s) · {dryRun.data.impact.corps} corp(s) holding{" "}
                  {dryRun.data.impact.corpBankCredits.toLocaleString()} cr · {dryRun.data.impact.ownedPlanets} owned planet(s) ·{" "}
                  {dryRun.data.impact.corpHeldPorts} corp-held port(s) · {dryRun.data.impact.feedEvents.toLocaleString()} feed row(s) ·{" "}
                  {dryRun.data.impact.logRows.toLocaleString()} log row(s) · ≈{dryRun.data.impact.estimatedExportSizeKB.toLocaleString()} KB to export
                </p>
                {!dryRun.data.canProceed && <p className="error">A check FAILED — ending this season will not do what you want.</p>}
              </div>
            )}
            <label>type the season id to confirm</label>
            <input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={endTarget} />
            <div style={{ marginTop: 10 }}>
              <button
                className="danger"
                disabled={confirmName !== endTarget || end.isPending}
                onClick={() => end.mutate({ seasonId: endTarget })}
              >
                {end.isPending ? "ending…" : "END SEASON"}
              </button>
            </div>
          </>
        )}
        {end.error && <p className="error">{end.error.message}</p>}
        {end.data && (
          <p className="ok">
            ended — winner: {end.data.standings[0]?.handle ?? "nobody"} ({end.data.standings.length} players)
          </p>
        )}
      </div>

      <h2>⏱ Run a world tick</h2>
      <p className="dim">
        The world ticks every 4h (markets, port upkeep, planet production, shield regen, merc wages, NPC
        lifecycle) with a daily leg at 00:10 UTC. This runs it now, without waiting for the cron or the
        dead-man ping. It takes the <strong>same boundary claim</strong> the scheduled run does — a boundary
        already applied reports "already claimed" and does nothing, because re-applying one would pay a
        second tick's worth of the economy. There is deliberately no override.
      </p>
      <div style={{ maxWidth: 560 }}>
        <label>galaxy (blank = every active galaxy, exactly like the cron)</label>
        <select value={tickGalaxy} onChange={(e) => setTickGalaxy(e.target.value)}>
          <option value="">all active galaxies</option>
          {rows.filter((g) => g.status === "active").map((g) => (
            <option key={g.id} value={g.id}>{g.name} ({g.id})</option>
          ))}
        </select>
        <label style={{ display: "block", marginTop: 8 }}>
          <input type="checkbox" checked={tickDaily} onChange={(e) => setTickDaily(e.target.checked)} /> also run the daily leg
          (ordnance compounding, standing decay, chat retention, event slate)
        </label>
        <div style={{ marginTop: 10 }}>
          <button disabled={runTick.isPending} onClick={() => runTick.mutate({ ...(tickGalaxy ? { galaxyId: tickGalaxy } : {}), daily: tickDaily })}>
            {runTick.isPending ? "ticking…" : "run tick now"}
          </button>
        </div>
        {runTick.error && <p className="error">{runTick.error.message}</p>}
        {runTick.data && (
          <p className={runTick.data.ticked > 0 ? "ok" : "dim"}>
            ticked {runTick.data.ticked} galax{runTick.data.ticked === 1 ? "y" : "ies"}
            {runTick.data.alreadyClaimed > 0 ? `, ${runTick.data.alreadyClaimed} already claimed this boundary (skipped)` : ""} in{" "}
            {runTick.data.ms.toLocaleString()} ms.
          </p>
        )}
      </div>

      <h2>☢ Nuke a galaxy</h2>
      <p className="dim">
        TOTAL removal — world, players, corps, logs, feed, summary: gone. Not archival, not reversible. Lifetime
        trophies and feedback survive (account-level). For abandoned tests and botched generations.
      </p>
      <div style={{ maxWidth: 480 }}>
        <label>galaxy</label>
        <select value={nukeTarget} onChange={(e) => { setNukeTarget(e.target.value); setNukeConfirm(""); }}>
          <option value="">choose…</option>
          {rows.map((g) => (
            <option key={g.id} value={g.id}>{g.name} ({g.id}) · {g.status} · {g.activePlayers} active</option>
          ))}
        </select>
        {nukeGalaxy && (
          <>
            {nukeGalaxy.activePlayers > 0 && (
              <p className="error">⚠ {nukeGalaxy.activePlayers} active player{nukeGalaxy.activePlayers === 1 ? "" : "s"} will be erased with it.</p>
            )}
            <label>type the galaxy NAME ("{nukeGalaxy.name}") to arm</label>
            <input value={nukeConfirm} onChange={(e) => setNukeConfirm(e.target.value)} placeholder={nukeGalaxy.name} />
            <div style={{ marginTop: 10 }}>
              <button
                className="danger"
                disabled={nukeConfirm !== nukeGalaxy.name || nuke.isPending}
                onClick={() => nuke.mutate({ galaxyId: nukeTarget, confirmName: nukeConfirm })}
              >
                {nuke.isPending ? "nuking…" : "☢ NUKE GALAXY"}
              </button>
            </div>
          </>
        )}
        {nuke.error && <p className="error">{nuke.error.message}</p>}
        {nuke.data && <p className="ok">gone. like it never happened.</p>}
      </div>
    </>
  );
}
