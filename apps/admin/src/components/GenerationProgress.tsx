/**
 * Live pass-by-pass generation progress — shared by the Seasons wizard and
 * GalaxyDetail (so a generating galaxy stays observable after you navigate
 * away). Polls every 2s UNTIL the galaxy leaves 'generating' — including
 * through the deferred-create race where the first fetch can land before
 * the galaxy row commits (the old version stopped polling on that error
 * and looked hung forever).
 */
import { useEffect, useState } from "react";
import { trpc } from "../trpc.js";

export function GenerationProgress({ galaxyId }: { galaxyId: string }) {
  const progress = trpc.admin.worlds.progress.useQuery(
    { galaxyId },
    {
      // Keep polling while we have no data yet (first fetch pending or the
      // deferred-create NOT_FOUND race) — only stop once the galaxy has
      // demonstrably left 'generating'.
      refetchInterval: (q) => (q.state.data && q.state.data.status !== "generating" ? false : 2000),
      retry: true,
    }
  );
  const utils = trpc.useUtils();
  const resume = trpc.admin.worlds.resume.useMutation({ onSuccess: () => void utils.admin.worlds.progress.invalidate() });
  const [stalledSince, setStalledSince] = useState<number | null>(null);

  const d = progress.data;
  const doneCount = d?.passes.filter((p) => p.done).length ?? 0;

  // Stall detection: no new pass for 3 minutes while still 'generating'
  // (the worker sweep picks up deferred builds within ~60s, so a fresh
  // shell legitimately sits at 0/7 for a minute — don't cry wolf).
  useEffect(() => {
    setStalledSince(Date.now());
  }, [doneCount]);
  const stalled = d?.status === "generating" && stalledSince !== null && Date.now() - stalledSince > 180_000;

  if (!d) return <p className="dim">waiting for the galaxy shell…</p>;
  return (
    <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginTop: 12 }}>
      <strong>
        {d.name} · {d.sectorCount.toLocaleString()} sectors ·{" "}
        <span className={d.status === "active" ? "ok" : d.status === "generating" ? "" : "dim"}>{d.status}</span>
        {d.status === "generating" &&
          (doneCount === 0 ? " — queued for the worker (picks up within ~60s)" : ` — pass ${Math.min(doneCount + 1, d.passes.length)}/${d.passes.length}`)}
      </strong>
      <div style={{ marginTop: 8 }}>
        {d.passes.map((p, i) => (
          <div key={p.pass} style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 2 }}>
            <span style={{ width: 18 }}>{p.done ? "✅" : d.status === "generating" && i === doneCount ? "⏳" : "·"}</span>
            <span style={{ width: 140 }}>{p.pass}</span>
            <span className="dim">
              {p.done && p.rowCounts
                ? Object.entries(p.rowCounts).map(([k, v]) => `${k} ${Number(v).toLocaleString()}`).join(" · ")
                : d.status === "generating" && i === doneCount
                  ? "working…"
                  : ""}
            </span>
          </div>
        ))}
      </div>
      {stalled && (
        <div style={{ marginTop: 8 }}>
          <p className="error">No progress for 3 minutes — the worker sweep should have this. Resume runs the remaining passes now.</p>
          <button disabled={resume.isPending} onClick={() => resume.mutate({ galaxyId })}>
            {resume.isPending ? "resuming…" : "resume generation"}
          </button>
          {resume.error && <p className="error">{resume.error.message}</p>}
        </div>
      )}
      {d.status === "active" && <p className="ok" style={{ marginTop: 8 }}>galaxy is LIVE — the season is joinable.</p>}
    </div>
  );
}
