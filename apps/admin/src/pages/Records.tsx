/** Hall of Records — past seasons and their ceremonies (meta-social §5). Read-only; doubles as endSeason QA. */
import { useState } from "react";
import { trpc } from "../trpc.js";

export function Records() {
  const past = trpc.season.past.useQuery({ limit: 50 });
  const [openId, setOpenId] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const utils = trpc.useUtils();

  /**
   * Season export (#21) — Postgres is the archive of record, so the export
   * is a query and the browser writes the file. No GCS plumbing: an operator
   * who wants a dataset gets a .json, and nothing new has to be lifecycled.
   */
  const download = async (seasonId: string) => {
    setDownloading(seasonId);
    setExportError(null);
    try {
      const data = await utils.admin.seasons.export.fetch({ seasonId });
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${seasonId}-season-export.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(null);
    }
  };

  return (
    <>
      <h1>Hall of Records</h1>
      {past.error && <p className="error">{past.error.message}</p>}
      {exportError && <p className="error">{exportError}</p>}
      {(past.data ?? []).length === 0 && !past.isLoading && <p className="dim">No seasons have ended yet.</p>}
      <p className="dim">
        <strong>export</strong> downloads the full season dataset — season meta, the ceremony, and every
        captain's stats, standing and wallet — as JSON. Audited (who pulled it, when).
      </p>
      <table>
        <thead>
          <tr><th>ended</th><th>season</th><th>headline</th><th>captains</th><th /><th /></tr>
        </thead>
        <tbody>
          {(past.data ?? []).map((s: NonNullable<typeof past.data>[number]) => (
            <tr key={s.seasonId}>
              <td className="dim">{new Date(s.endedAt).toLocaleDateString()}</td>
              <td>{s.name}</td>
              <td className="dim">{s.headline}</td>
              <td>{s.playerCount}</td>
              <td><button onClick={() => setOpenId(openId === s.seasonId ? null : s.seasonId)}>{openId === s.seasonId ? "close" : "ceremony"}</button></td>
              <td>
                <button className="ghost" disabled={downloading === s.seasonId} onClick={() => void download(s.seasonId)}>
                  {downloading === s.seasonId ? "building…" : "export"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {openId && <Ceremony seasonId={openId} />}
    </>
  );
}

function Ceremony({ seasonId }: { seasonId: string }) {
  const summary = trpc.season.summary.useQuery({ seasonId });
  if (summary.error) return <p className="error">{summary.error.message}</p>;
  const s = summary.data;
  if (!s) return <p className="dim">loading…</p>;
  const winners = (s.categoryWinners ?? []) as Array<{ category: string; label: string; icon: string; handle: string; value: number }>;
  const board = (s.topBoard ?? []) as Array<{ playerId: string; handle: string; score: number; xp: number; credits: number }>;
  return (
    <>
      <h2>{s.name}</h2>
      <p>{s.headline}</p>
      <div style={{ display: "flex", gap: 32, flexWrap: "wrap" }}>
        <div>
          <h3>medals</h3>
          <table>
            <tbody>
              {winners.map((w) => (
                <tr key={w.category}>
                  <td>{w.icon} {w.label}</td>
                  <td>{w.handle}</td>
                  <td className="dim">{w.value.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3>top board</h3>
          <table>
            <tbody>
              {board.map((b, i) => (
                <tr key={b.playerId}>
                  <td className="dim">#{i + 1}</td>
                  <td>{b.handle}</td>
                  <td className="dim">{b.score.toLocaleString()} pts</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
