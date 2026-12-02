/**
 * Moderation desk (meta-social spec §1 + comms-hub v0.3 §5 leg 6) — reports
 * from corp chat, Galaxy posts and hails land here with frozen evidence.
 * Actions: resolve with a note; hide/restore a post or hail (evidence stays,
 * clients drop it live); delete a corp message (corp-lane fan-out); silence
 * the author on every chat surface (1h / 24h / 7d / season). Active silences
 * list below with revoke. Everything here is audited; moderator role suffices.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

type Duration = "1h" | "24h" | "7d" | "season";

export function Moderation() {
  const [tab, setTab] = useState<"pending" | "resolved">("pending");
  const reports = trpc.admin.social.reports.useQuery({ status: tab, limit: 100 });
  const silences = trpc.admin.social.silences.useQuery({});
  const utils = trpc.useUtils();
  const [resolution, setResolution] = useState<Record<number, string>>({});
  const [reason, setReason] = useState<Record<number, string>>({});
  const [silenceReason, setSilenceReason] = useState<Record<number, string>>({});
  const [duration, setDuration] = useState<Record<number, Duration>>({});

  const refresh = () => {
    void utils.admin.social.reports.invalidate();
    void utils.admin.social.silences.invalidate();
  };
  const resolve = trpc.admin.social.resolveReport.useMutation({ onSuccess: refresh });
  const remove = trpc.admin.social.deleteCorpMessage.useMutation({ onSuccess: refresh });
  const hide = trpc.admin.social.hideMessage.useMutation({ onSuccess: refresh });
  const restore = trpc.admin.social.restoreMessage.useMutation({ onSuccess: refresh });
  const silence = trpc.admin.social.silence.useMutation({ onSuccess: refresh });
  const revoke = trpc.admin.social.revokeSilence.useMutation({ onSuccess: refresh });

  type ReportRow = NonNullable<typeof reports.data>[number];
  const rows: ReportRow[] = reports.data ?? [];
  const kindOf = (r: ReportRow): { kind: "galaxy_message" | "hail_message"; id: number } | null =>
    r.galaxyMessageId != null ? { kind: "galaxy_message", id: r.galaxyMessageId } : r.hailMessageId != null ? { kind: "hail_message", id: r.hailMessageId } : null;

  return (
    <>
      <h1>Moderation</h1>
      <p className="dim">
        Reports carry a frozen snapshot — retention pruning and hides can't erase the evidence. Hiding a post or hail keeps the row and
        drops it from connected clients live; deleting a corp message fans a corp-lane event. Three distinct reporters hide a post or
        hail automatically (<code>meta_social.chat.reportAutoHideThreshold</code>). Everything here is audited.
      </p>
      <div style={{ marginBottom: 12 }}>
        <button className={tab === "pending" ? "" : "ghost"} onClick={() => setTab("pending")}>pending</button>{" "}
        <button className={tab === "resolved" ? "" : "ghost"} onClick={() => setTab("resolved")}>resolved</button>
      </div>
      {reports.error && <p className="error">{reports.error.message}</p>}
      {rows.length === 0 && !reports.isLoading && <p className="dim">Queue is empty. The galaxy behaves.</p>}
      {rows.map((r) => {
        const snap = (r.snapshot ?? {}) as { handle?: string; playerId?: string; body?: string; at?: string; hailId?: number };
        const target = kindOf(r);
        return (
          <div key={r.id} style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
            <div className="dim">
              #{r.id} · <b>{r.kind}</b> · galaxy {r.galaxyId} · {new Date(r.createdAt).toLocaleString()}
              {snap.hailId != null && <> · hail #{snap.hailId}</>}
            </div>
            <p style={{ margin: "8px 0 4px" }}>
              <strong>{snap.handle ?? "unknown"}:</strong> “{snap.body ?? "(no snapshot)"}”
            </p>
            <p className="dim" style={{ margin: "0 0 8px" }}>reported: {r.reason}</p>
            {tab === "pending" && (
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
                <div>
                  <input placeholder="resolution note" value={resolution[r.id] ?? ""} onChange={(e) => setResolution({ ...resolution, [r.id]: e.target.value })} />{" "}
                  <button disabled={!(resolution[r.id] ?? "").trim() || resolve.isPending} onClick={() => resolve.mutate({ reportId: r.id, resolution: resolution[r.id]!.trim() })}>
                    resolve
                  </button>
                </div>
                {r.corpMessageId != null && (
                  <div>
                    <input placeholder="type a delete reason to arm" value={reason[r.id] ?? ""} onChange={(e) => setReason({ ...reason, [r.id]: e.target.value })} />{" "}
                    <button className="danger" disabled={!(reason[r.id] ?? "").trim() || remove.isPending} onClick={() => remove.mutate({ messageId: r.corpMessageId!, reason: reason[r.id]!.trim() })}>
                      DELETE MESSAGE
                    </button>
                  </div>
                )}
                {target && (
                  <div>
                    <input placeholder="type a hide reason to arm" value={reason[r.id] ?? ""} onChange={(e) => setReason({ ...reason, [r.id]: e.target.value })} />{" "}
                    <button className="danger" disabled={!(reason[r.id] ?? "").trim() || hide.isPending} onClick={() => hide.mutate({ kind: target.kind, messageId: target.id, reason: reason[r.id]!.trim() })}>
                      HIDE
                    </button>
                  </div>
                )}
                {snap.playerId && (
                  <div>
                    <select value={duration[r.id] ?? "24h"} onChange={(e) => setDuration({ ...duration, [r.id]: e.target.value as Duration })}>
                      {(["1h", "24h", "7d", "season"] as const).map((d) => (
                        <option key={d} value={d}>{d}</option>
                      ))}
                    </select>{" "}
                    <input placeholder="silence reason (to arm)" value={silenceReason[r.id] ?? ""} onChange={(e) => setSilenceReason({ ...silenceReason, [r.id]: e.target.value })} />{" "}
                    <button
                      className="danger"
                      disabled={!(silenceReason[r.id] ?? "").trim() || silence.isPending}
                      onClick={() => silence.mutate({ playerId: snap.playerId!, duration: duration[r.id] ?? "24h", reason: silenceReason[r.id]!.trim() })}
                    >
                      SILENCE {snap.handle ?? "author"}
                    </button>
                  </div>
                )}
              </div>
            )}
            {tab === "resolved" && (
              <p className="dim">
                status: {r.status}
                {target && (
                  <>
                    {" · "}
                    <button className="ghost" disabled={restore.isPending} onClick={() => restore.mutate({ kind: target.kind, messageId: target.id })}>
                      restore message
                    </button>
                  </>
                )}
              </p>
            )}
          </div>
        );
      })}

      <h2>Active silences</h2>
      <p className="dim">A silenced captain can read everything and post nothing — corp chat, Galaxy posts, hails — until the time below. Revoke ends it now.</p>
      {silences.error && <p className="error">{silences.error.message}</p>}
      {(silences.data ?? []).length === 0 && !silences.isLoading && <p className="dim">Nobody is silenced.</p>}
      {(silences.data ?? []).length > 0 && (
        <table>
          <thead>
            <tr><th>captain</th><th>galaxy</th><th>until</th><th>reason</th><th>by</th><th /></tr>
          </thead>
          <tbody>
            {(silences.data ?? []).map((s) => (
              <tr key={s.id}>
                <td>{s.handle}</td>
                <td className="dim">{s.galaxyId}</td>
                <td>{new Date(s.until).toLocaleString()}</td>
                <td>{s.reason}</td>
                <td className="dim">{s.createdBy}</td>
                <td><button className="ghost" disabled={revoke.isPending} onClick={() => revoke.mutate({ silenceId: s.id })}>revoke</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
