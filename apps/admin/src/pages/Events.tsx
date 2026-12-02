/**
 * GM events desk (missions spec §3) — live board with participation, and
 * one-click spin-up from VALIDATED templates. Objectives are never editable
 * here (the "kill Peter" fix stays structural); overrides are bounded:
 * title, duration, reward scale 0.5–2×, optional future start (season arcs).
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

export function Events() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");
  const board = trpc.admin.events.board.useQuery({ galaxyId }, { enabled: !!galaxyId });
  const templates = trpc.admin.events.templates.useQuery();
  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.events.board.invalidate();

  const spinUp = trpc.admin.events.spinUp.useMutation({ onSuccess: () => { refresh(); setTitleOverride(""); } });
  const end = trpc.admin.events.end.useMutation({ onSuccess: refresh });
  const extend = trpc.admin.events.extend.useMutation({ onSuccess: refresh });
  const remove = trpc.admin.events.delete.useMutation({ onSuccess: () => { refresh(); setDeleteArm(null); setDeleteConfirm(""); } });
  const reseed = trpc.admin.ops.reseedDailyEvents.useMutation({ onSuccess: refresh });

  const [cadence, setCadence] = useState<"adhoc" | "season">("adhoc");
  const [templateKey, setTemplateKey] = useState("");
  const [titleOverride, setTitleOverride] = useState("");
  const [durationHours, setDurationHours] = useState("24");
  const [rewardScale, setRewardScale] = useState("1");
  const [startAt, setStartAt] = useState("");
  const [endArm, setEndArm] = useState<string | null>(null);
  const [extendHours, setExtendHours] = useState<Record<string, string>>({});
  const [deleteArm, setDeleteArm] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");

  const pool = templates.data?.[cadence] ?? [];
  const selected = pool.find((t: (typeof pool)[number]) => t.key === templateKey);
  const canSpin =
    !!galaxyId && !!selected && Number(durationHours) >= 1 && Number(durationHours) <= 336 &&
    Number(rewardScale) >= 0.5 && Number(rewardScale) <= 2;

  type Row = NonNullable<typeof board.data>[number];
  const rows: Row[] = board.data ?? [];

  return (
    <>
      <h1>Events</h1>
      <p className="dim">
        The live-content desk: spin up invasions and rushes from validated templates, schedule season arcs, watch participation, pull the plug early.
      </p>
      <div style={{ marginBottom: 12 }}>
        <select value={galaxyId} onChange={(e) => setGalaxyId(e.target.value)}>
          <option value="">— galaxy —</option>
          {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
            <option key={g.id} value={g.id}>{g.name} ({g.activePlayers} active) · {g.status}</option>
          ))}
        </select>
      </div>

      <div style={{ border: "1px solid #234023", borderRadius: 8, padding: 12, marginBottom: 16 }}>
        <strong>⚡ Spin up an event</strong>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
          <select value={cadence} onChange={(e) => { setCadence(e.target.value as "adhoc" | "season"); setTemplateKey(""); }}>
            <option value="adhoc">adhoc (GM whim)</option>
            <option value="season">season (arc / chase items)</option>
          </select>
          <select value={templateKey} onChange={(e) => setTemplateKey(e.target.value)}>
            <option value="">— template —</option>
            {pool.map((t: (typeof pool)[number]) => (
              <option key={t.key} value={t.key}>{t.title} · {t.tier}</option>
            ))}
          </select>
          <input style={{ width: 200 }} placeholder="title override (optional)" value={titleOverride} onChange={(e) => setTitleOverride(e.target.value)} />
          <label>hours <input style={{ width: 60 }} value={durationHours} onChange={(e) => setDurationHours(e.target.value)} /></label>
          <label>reward × <input style={{ width: 50 }} value={rewardScale} onChange={(e) => setRewardScale(e.target.value)} /></label>
          <label>start (blank = now) <input type="datetime-local" value={startAt} onChange={(e) => setStartAt(e.target.value)} /></label>
          <button
            disabled={!canSpin || spinUp.isPending}
            onClick={() =>
              spinUp.mutate({
                galaxyId,
                cadence,
                templateKey,
                durationHours: Number(durationHours),
                rewardScale: Number(rewardScale),
                ...(titleOverride.trim() ? { title: titleOverride.trim() } : {}),
                ...(startAt ? { startAt: new Date(startAt).toISOString() } : {}),
              })
            }
          >
            {spinUp.isPending ? "launching…" : "launch"}
          </button>
        </div>
        {selected && (
          <p className="dim" style={{ marginTop: 8 }}>
            {selected.description} · objectives:{" "}
            {selected.objectives.map((o: (typeof selected.objectives)[number]) => o.description).join(" + ")} · base rewards:{" "}
            {selected.rewards.credits.toLocaleString()} cr, {selected.rewards.xp} xp, {selected.rewards.turns} turns
            {selected.rewards.alignment ? `, ${selected.rewards.alignment > 0 ? "+" : ""}${selected.rewards.alignment} alignment` : ""}
            {(selected.rewards.items ?? []).length > 0 ? `, items: ${(selected.rewards.items ?? []).map((i: { itemId: string }) => i.itemId).join(", ")}` : ""}
          </p>
        )}
        {spinUp.error && <p className="error">{spinUp.error.message}</p>}
        {spinUp.data && <p className="dim">event {spinUp.data.status}: {spinUp.data.eventId}</p>}
      </div>

      {galaxyId && (
        <>
          <h2>Board</h2>
          <p className="dim">
            <strong>extend</strong> adds hours to the current window (an ended event whose new window is live
            comes BACK — enrolment and progress are untouched). <strong>end</strong> freezes progress and
            leaves the event on the board. <strong>delete</strong> removes a mis-spun event and every
            player's progress with it — type the title to arm. All three are audited.
          </p>
          {board.error && <p className="error">{board.error.message}</p>}
          {extend.error && <p className="error">{extend.error.message}</p>}
          {remove.error && <p className="error">{remove.error.message}</p>}
          <table>
            <thead>
              <tr><th>title</th><th>cadence</th><th>tier</th><th>status</th><th>window</th><th>enrolled</th><th>done</th><th>claimed</th><th></th></tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id}>
                  <td>{e.title}{e.faction ? <span className="dim"> · {e.faction}</span> : ""}</td>
                  <td className="dim">{e.cadence}</td>
                  <td className="dim">{e.tier}</td>
                  <td className={e.status === "active" ? "ok" : "dim"}>{e.status}</td>
                  <td className="dim">
                    {e.startAt ? new Date(e.startAt).toLocaleString() : "—"} → {e.endAt ? new Date(e.endAt).toLocaleString() : "—"}
                  </td>
                  <td>{e.enrolled}</td>
                  <td>{e.completed}</td>
                  <td>{e.claimed}</td>
                  <td>
                    {e.status !== "archived" && (
                      <>
                        <input
                          style={{ width: 52 }}
                          placeholder="hrs"
                          value={extendHours[e.id] ?? ""}
                          onChange={(ev) => setExtendHours({ ...extendHours, [e.id]: ev.target.value })}
                        />{" "}
                        <button
                          className="ghost"
                          disabled={!Number(extendHours[e.id]) || extend.isPending}
                          onClick={() => {
                            extend.mutate({ eventId: e.id, hours: Number(extendHours[e.id]) });
                            setExtendHours({ ...extendHours, [e.id]: "" });
                          }}
                        >
                          extend
                        </button>{" "}
                      </>
                    )}
                    {(e.status === "active" || e.status === "scheduled") &&
                      (endArm === e.id ? (
                        <>
                          <button className="danger" disabled={end.isPending} onClick={() => { end.mutate({ eventId: e.id }); setEndArm(null); }}>
                            confirm end
                          </button>{" "}
                          <button className="ghost" onClick={() => setEndArm(null)}>cancel</button>
                        </>
                      ) : (
                        <button className="ghost" onClick={() => setEndArm(e.id)}>end early</button>
                      ))}{" "}
                    {deleteArm === e.id ? (
                      <>
                        <input
                          style={{ width: 140 }}
                          placeholder={e.title}
                          value={deleteConfirm}
                          onChange={(ev) => setDeleteConfirm(ev.target.value)}
                        />{" "}
                        <button
                          className="danger"
                          disabled={deleteConfirm !== e.title || remove.isPending}
                          onClick={() => remove.mutate({ eventId: e.id, confirmName: deleteConfirm })}
                        >
                          DELETE
                        </button>{" "}
                        <button className="ghost" onClick={() => { setDeleteArm(null); setDeleteConfirm(""); }}>cancel</button>
                      </>
                    ) : (
                      <button className="ghost" onClick={() => { setDeleteArm(e.id); setDeleteConfirm(""); }}>delete</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && !board.isLoading && <p className="dim">No events in this galaxy yet — the daily slate lands on the next 4h tick, or launch one above.</p>}

          <h2>Daily slate</h2>
          <p className="dim">
            The daily missions regenerate at 00:10 UTC on the worker. Run it by hand when a galaxy came up
            after that window, or when a deploy ate the job — ids are day-keyed, so re-running only fills
            gaps and nobody's progress resets. Audited.
          </p>
          <button disabled={reseed.isPending} onClick={() => reseed.mutate({ galaxyId })}>
            {reseed.isPending ? "seeding…" : "reseed daily events"}
          </button>
          {reseed.error && <p className="error">{reseed.error.message}</p>}
          {reseed.data && (
            <p className="ok">
              {reseed.data.created === 0 ? "slate was already complete — nothing created." : `${reseed.data.created} daily event(s) created.`}
            </p>
          )}
        </>
      )}
    </>
  );
}
